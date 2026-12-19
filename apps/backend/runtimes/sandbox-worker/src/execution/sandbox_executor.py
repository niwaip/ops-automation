import asyncio
import json
import os
import re
import tempfile
from typing import Any, Dict, List, Tuple

import certifi

from .runner_template import RUNNER_TEMPLATE

DEFAULT_EXECUTION_TIMEOUT_SECONDS = int(os.getenv('SANDBOX_EXECUTION_TIMEOUT_SECONDS', '120'))
MAX_LOG_LINES = 2000


def _clean_code(code: str) -> str:
    """Strip markdown fences from code."""
    if '```' not in code:
        return code
    match = re.search(r'```(?:python)?\n?(.*?)```', code, re.DOTALL)
    if match:
        return match.group(1).strip()
    clean = re.sub(r'```[a-zA-Z]*\n?', '', code)
    return clean.replace('```', '').strip()


def _prepare_sandbox_files(
    code: str,
    fn_name: str,
    input_data: Dict[str, Any],
    attempt: int,
    temp_dir: str,
) -> Tuple[str, str, Dict[str, str]]:
    """Create activity, input, runner, and JSON config files inside *temp_dir*."""
    cert_path = certifi.where()
    clean_code = _clean_code(code)

    activity_file = os.path.join(temp_dir, 'activity.py')
    input_file = os.path.join(temp_dir, 'input.json')
    config_file = os.path.join(temp_dir, 'runner_config.json')
    runner_file = os.path.join(temp_dir, 'runner.py')
    result_file = os.path.join(temp_dir, 'result.json')

    with open(activity_file, 'w', encoding='utf-8') as file:
        file.write(clean_code)

    with open(input_file, 'w', encoding='utf-8') as file:
        json.dump(input_data, file)

    with open(config_file, 'w', encoding='utf-8') as file:
        json.dump(
            {
                'cert_path': cert_path,
                'input_file': input_file,
                'activity_file': activity_file,
                'result_file': result_file,
                'fn_name': fn_name,
                'attempt': attempt,
            },
            file,
        )

    with open(runner_file, 'w', encoding='utf-8') as file:
        file.write(RUNNER_TEMPLATE)

    child_env = os.environ.copy()
    child_env['SSL_CERT_FILE'] = cert_path
    child_env['REQUESTS_CA_BUNDLE'] = cert_path

    return runner_file, config_file, child_env


def _append_log(logs: List[str], line: str) -> None:
    if len(logs) < MAX_LOG_LINES:
        logs.append(line)
    elif len(logs) == MAX_LOG_LINES:
        logs.append('[WARN] Log output truncated after maximum line limit')


async def _terminate_process(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is None:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await proc.wait()
        except Exception:
            pass


def _parse_result(
    result_file: str,
    execution_logs: List[str],
    missing_traceback: str = '',
) -> Dict[str, Any]:
    """Read and parse the result JSON file."""
    try:
        if os.path.exists(result_file):
            with open(result_file, 'r', encoding='utf-8') as file:
                result = json.load(file)
            return {
                'result': result.get('result'),
                'error': result.get('error'),
                'traceback': result.get('traceback'),
                'logs': execution_logs,
                'success': result.get('success', result.get('error') is None),
                'error_type': result.get('error_type'),
                'non_retryable': result.get('non_retryable', False),
            }
        return {
            'result': None,
            'error': 'Sandbox failed to write result file',
            'traceback': missing_traceback,
            'logs': execution_logs,
            'success': False,
        }
    except Exception as exc:
        return {
            'result': None,
            'error': f'Result parsing error: {str(exc)}',
            'logs': execution_logs,
            'success': False,
        }


async def execute_in_sandbox(
    code: str,
    fn_name: str,
    input_data: Dict[str, Any],
    attempt: int = 1,
    timeout_seconds: int = DEFAULT_EXECUTION_TIMEOUT_SECONDS,
) -> Dict[str, Any]:
    """Execute Python code in an isolated sandbox subprocess with timeout & cleanup."""
    with tempfile.TemporaryDirectory() as temp_dir:
        runner_file, config_file, child_env = _prepare_sandbox_files(
            code, fn_name, input_data, attempt, temp_dir
        )
        result_file = os.path.join(temp_dir, 'result.json')

        proc = await asyncio.create_subprocess_exec(
            'python3',
            runner_file,
            config_file,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=child_env,
        )

        execution_logs: List[str] = []
        try:
            stdout, stderr = await asyncio.wait_for(
                proc.communicate(), timeout=timeout_seconds
            )
        except asyncio.TimeoutError:
            await _terminate_process(proc)
            return {
                'result': None,
                'error': f'Sandbox execution timed out after {timeout_seconds}s',
                'logs': execution_logs,
                'success': False,
            }
        finally:
            await _terminate_process(proc)

        stdout_str = stdout.decode('utf-8', errors='replace') if stdout else ''
        stderr_str = stderr.decode('utf-8', errors='replace') if stderr else ''

        if stderr_str:
            for line in stderr_str.strip().split('\n'):
                if line:
                    _append_log(execution_logs, f'[Python stderr] {line}')
        if stdout_str.strip():
            for line in stdout_str.strip().split('\n'):
                if line:
                    _append_log(execution_logs, f'[Activity stdout] {line}')

        return _parse_result(
            result_file,
            execution_logs,
            missing_traceback=f'Stdout: {stdout_str[:4000]}\nStderr: {stderr_str[:4000]}',
        )


async def execute_in_sandbox_streaming(
    code: str,
    fn_name: str,
    input_data: Dict[str, Any],
    on_log,
    attempt: int = 1,
    timeout_seconds: int = DEFAULT_EXECUTION_TIMEOUT_SECONDS,
) -> Dict[str, Any]:
    """Execute Python code in sandbox and stream stdout/stderr logs with timeout & cleanup."""
    with tempfile.TemporaryDirectory() as temp_dir:
        runner_file, config_file, child_env = _prepare_sandbox_files(
            code, fn_name, input_data, attempt, temp_dir
        )
        result_file = os.path.join(temp_dir, 'result.json')

        proc = await asyncio.create_subprocess_exec(
            'python3',
            runner_file,
            config_file,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=child_env,
        )

        execution_logs: List[str] = []

        async def forward_stream(stream, prefix: str):
            while True:
                try:
                    line = await stream.readline()
                except ValueError:
                    # Handle lines exceeding asyncio StreamReader limit gracefully
                    chunk = await stream.read(65536)
                    if not chunk:
                        break
                    decoded = chunk.decode('utf-8', errors='replace').rstrip('\n')
                    log_line = f'{prefix} {decoded}'
                    _append_log(execution_logs, log_line)
                    if len(execution_logs) <= MAX_LOG_LINES:
                        await on_log(log_line)
                    continue
                if not line:
                    break
                decoded = line.decode('utf-8', errors='replace').rstrip('\n')
                if not decoded:
                    continue
                log_line = f'{prefix} {decoded}'
                _append_log(execution_logs, log_line)
                if len(execution_logs) <= MAX_LOG_LINES:
                    await on_log(log_line)

        try:
            await asyncio.wait_for(
                asyncio.gather(
                    forward_stream(proc.stdout, '[Activity stdout]'),
                    forward_stream(proc.stderr, '[Python stderr]'),
                    proc.wait(),
                ),
                timeout=timeout_seconds,
            )
        except asyncio.TimeoutError:
            await _terminate_process(proc)
            return {
                'result': None,
                'error': f'Sandbox execution timed out after {timeout_seconds}s',
                'logs': execution_logs,
                'success': False,
            }
        finally:
            await _terminate_process(proc)

        return _parse_result(
            result_file,
            execution_logs,
            missing_traceback='Result file not found',
        )
