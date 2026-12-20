import {
  ActionType,
  Assertion,
  Locator,
  LocatorType,
  WaitType,
} from '../types/template.types';

export interface ParsedScriptAction {
  action: ActionType;
  locator?: Locator;
  params?: Record<string, string | number>;
  wait?: { type: WaitType; value: number | string };
  assertions?: Assertion[];
  line: number;
  raw: string;
}

export interface ScriptParseDiagnostic {
  severity: 'warning' | 'error';
  code: string;
  line: number;
  message: string;
  statement?: string;
}

export interface ScriptParseResult {
  actions: ParsedScriptAction[];
  diagnostics: ScriptParseDiagnostic[];
}

interface CallSegment {
  name: string;
  args: ParsedArg[];
}

type ParsedArg =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'object'; properties: Record<string, ParsedArg> }
  | { kind: 'identifier'; name: string }
  | { kind: 'call'; chain: CallSegment[]; raw: string }
  | { kind: 'raw'; raw: string };

interface StatementSlice {
  text: string;
  line: number;
}

/**
 * Single-pass Playwright script statement parser that preserves exact source order
 * without relying on dev-only compiler packages at runtime.
 */
export function parsePlaywrightScript(script: string): ScriptParseResult {
  const actions: ParsedScriptAction[] = [];
  const diagnostics: ScriptParseDiagnostic[] = [];

  const statements = splitStatements(script, diagnostics);
  for (const statement of statements) {
    const cleaned = stripLeadingModifiers(statement.text.trim());
    if (!cleaned) {
      continue;
    }

    // Ignore variable declarations / imports / boilerplate headers
    if (/^(?:import|export|test|describe|const|let|var|return|if|else|for|while|try|catch|finally|async\s+function|function)\b/.test(cleaned)) {
      // Handle `const x = await page.xxx()` only if it looks like a Playwright action
      const assignmentMatch = cleaned.match(/^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(.+)$/);
      if (assignmentMatch) {
        const rhs = stripLeadingModifiers(assignmentMatch[1]!.trim());
        if (rhs.startsWith('page.') || rhs.startsWith('expect(')) {
          handleExpression(rhs, statement.line, actions, diagnostics);
        }
      }
      continue;
    }

    if (cleaned.startsWith('page.') || cleaned.startsWith('expect(')) {
      handleExpression(cleaned, statement.line, actions, diagnostics);
      continue;
    }

    // Structural closing braces from wrapped test blocks are expected
    if (/^[}\]);]+$/.test(cleaned)) {
      continue;
    }
  }

  return { actions, diagnostics };
}

function handleExpression(
  expr: string,
  line: number,
  actions: ParsedScriptAction[],
  diagnostics: ScriptParseDiagnostic[]
): void {
  const chain = parseCallChain(expr);
  if (!chain || chain.length === 0) {
    diagnostics.push({
      severity: 'warning',
      code: 'UNPARSEABLE_STATEMENT',
      line,
      message: `Line ${line}: Unable to parse statement "${truncate(expr)}"`,
      statement: truncate(expr),
    });
    return;
  }

  const root = chain[0]!;
  if (root.name === 'page' && chain.length >= 2) {
    const parsed = parsePageCallChain(chain.slice(1), line, expr);
    if (parsed.action) {
      actions.push(parsed.action);
    } else if (parsed.diagnostic) {
      diagnostics.push(parsed.diagnostic);
    }
    return;
  }

  if (root.name === 'expect' && chain.length >= 2) {
    const parsed = parseExpectCallChain(root, chain.slice(1), line, expr);
    if (parsed.action) {
      actions.push(parsed.action);
    } else if (parsed.diagnostic) {
      diagnostics.push(parsed.diagnostic);
    }
    return;
  }

  diagnostics.push({
    severity: 'warning',
    code: 'UNSUPPORTED_STATEMENT',
    line,
    message: `Line ${line}: Unsupported Playwright statement "${truncate(expr)}"`,
    statement: truncate(expr),
  });
}

function parsePageCallChain(
  chain: CallSegment[],
  line: number,
  raw: string
): { action?: ParsedScriptAction; diagnostic?: ScriptParseDiagnostic } {
  const first = chain[0]!;
  const firstStr = readStringArg(first.args[0]);
  const secondStr = readStringArg(first.args[1]);

  if (chain.length === 1) {
    switch (first.name) {
      case 'goto': {
        if (!firstStr) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.goto', 'url') };
        }
        return {
          action: { action: 'navigate', params: { url: firstStr }, line, raw },
        };
      }
      case 'click': {
        if (!firstStr) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.click', 'selector') };
        }
        return {
          action: { action: 'click', locator: parseLocatorString(firstStr), line, raw },
        };
      }
      case 'fill': {
        if (!firstStr || secondStr === undefined) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.fill', 'selector and value') };
        }
        return {
          action: {
            action: 'fill',
            locator: parseLocatorString(firstStr),
            params: { value: secondStr },
            line,
            raw,
          },
        };
      }
      case 'selectOption': {
        if (!firstStr || secondStr === undefined) {
          return {
            diagnostic: missingArgDiagnostic(line, raw, 'page.selectOption', 'selector and value'),
          };
        }
        return {
          action: {
            action: 'select',
            locator: parseLocatorString(firstStr),
            params: { value: secondStr },
            line,
            raw,
          },
        };
      }
      case 'check': {
        if (!firstStr) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.check', 'selector') };
        }
        return {
          action: { action: 'check', locator: parseLocatorString(firstStr), line, raw },
        };
      }
      case 'hover': {
        if (!firstStr) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.hover', 'selector') };
        }
        return {
          action: { action: 'hover', locator: parseLocatorString(firstStr), line, raw },
        };
      }
      case 'press': {
        if (!firstStr || secondStr === undefined) {
          return { diagnostic: missingArgDiagnostic(line, raw, 'page.press', 'selector and key') };
        }
        return {
          action: {
            action: 'press',
            locator: parseLocatorString(firstStr),
            params: { key: secondStr },
            line,
            raw,
          },
        };
      }
      case 'waitForTimeout': {
        const ms = readNumberArg(first.args[0]);
        if (ms === undefined) {
          return {
            diagnostic: missingArgDiagnostic(line, raw, 'page.waitForTimeout', 'durationMs'),
          };
        }
        return {
          action: { action: 'wait', wait: { type: 'timeout', value: ms }, line, raw },
        };
      }
      case 'waitForSelector': {
        if (!firstStr) {
          return {
            diagnostic: missingArgDiagnostic(line, raw, 'page.waitForSelector', 'selector'),
          };
        }
        const opts = readObjectArg(first.args[1]);
        const stateVal = opts ? readStringArg(opts.state) : undefined;
        const waitType: WaitType = stateVal === 'hidden' || stateVal === 'detached' ? 'hidden' : 'visible';
        return {
          action: {
            action: 'wait',
            locator: parseLocatorString(firstStr),
            wait: { type: waitType, value: firstStr },
            line,
            raw,
          },
        };
      }
      case 'screenshot': {
        return { action: { action: 'screenshot', line, raw } };
      }
      default:
        return {
          diagnostic: {
            severity: 'warning',
            code: 'UNSUPPORTED_PAGE_METHOD',
            line,
            message: `Line ${line}: Unsupported page method "page.${first.name}" in "${truncate(raw)}"`,
            statement: truncate(raw),
          },
        };
    }
  }

  // Locator chains like page.getByRole('button', { name: 'Submit' }).click()
  const locator = extractLocatorFromSegment(first);
  if (!locator) {
    return {
      diagnostic: {
        severity: 'warning',
        code: 'UNSUPPORTED_LOCATOR_CHAIN',
        line,
        message: `Line ${line}: Unsupported Playwright chain "${truncate(raw)}"`,
        statement: truncate(raw),
      },
    };
  }

  // Skip optional positional qualifiers like .first() / .last() / .nth(0) while noting them
  let terminalIndex = 1;
  while (
    terminalIndex < chain.length - 1 &&
    (chain[terminalIndex]!.name === 'first' ||
      chain[terminalIndex]!.name === 'last' ||
      chain[terminalIndex]!.name === 'nth')
  ) {
    terminalIndex += 1;
  }

  const terminal = chain[terminalIndex]!;
  const mappedAction = mapPlaywrightMethod(terminal.name);
  if (!mappedAction) {
    return {
      diagnostic: {
        severity: 'warning',
        code: 'UNSUPPORTED_LOCATOR_ACTION',
        line,
        message: `Line ${line}: Unsupported locator action ".${terminal.name}()" in "${truncate(raw)}"`,
        statement: truncate(raw),
      },
    };
  }

  const params: Record<string, string | number> = {};
  if (mappedAction === 'fill' || mappedAction === 'select') {
    const val = readStringArg(terminal.args[0]);
    if (val === undefined) {
      return { diagnostic: missingArgDiagnostic(line, raw, `.${terminal.name}()`, 'value') };
    }
    params.value = val;
  } else if (mappedAction === 'press') {
    const key = readStringArg(terminal.args[0]);
    if (key === undefined) {
      return { diagnostic: missingArgDiagnostic(line, raw, `.${terminal.name}()`, 'key') };
    }
    params.key = key;
  } else if (mappedAction === 'wait') {
    const opts = readObjectArg(terminal.args[0]);
    const state = opts ? readStringArg(opts.state) : undefined;
    const waitType: WaitType = state === 'hidden' || state === 'detached' ? 'hidden' : 'visible';
    return {
      action: {
        action: 'wait',
        locator,
        wait: { type: waitType, value: locator.value },
        line,
        raw,
      },
    };
  }

  return {
    action: {
      action: mappedAction,
      locator,
      ...(Object.keys(params).length > 0 ? { params } : {}),
      line,
      raw,
    },
  };
}

function parseExpectCallChain(
  expectSeg: CallSegment,
  matcherChain: CallSegment[],
  line: number,
  raw: string
): { action?: ParsedScriptAction; diagnostic?: ScriptParseDiagnostic } {
  const targetArg = expectSeg.args[0];
  let locator: Locator | undefined;
  if (targetArg?.kind === 'call' && targetArg.chain[0]?.name === 'page' && targetArg.chain[1]) {
    locator = extractLocatorFromSegment(targetArg.chain[1]);
  }

  const matcher = matcherChain[0]!;
  const expectedStr = readStringArg(matcher.args[0]);
  const expectedNum = readNumberArg(matcher.args[0]);

  let assertion: Assertion | undefined;
  switch (matcher.name) {
    case 'toBeVisible':
      assertion = { type: 'visible', expected: true, ...(locator ? { locator } : {}) };
      break;
    case 'toBeHidden':
      assertion = { type: 'hidden', expected: true, ...(locator ? { locator } : {}) };
      break;
    case 'toHaveText':
    case 'toContainText':
      if (expectedStr !== undefined) {
        assertion = { type: 'text', expected: expectedStr, ...(locator ? { locator } : {}) };
      }
      break;
    case 'toHaveValue':
      if (expectedStr !== undefined) {
        assertion = { type: 'value', expected: expectedStr, ...(locator ? { locator } : {}) };
      }
      break;
    case 'toHaveCount':
      if (expectedNum !== undefined) {
        assertion = { type: 'count', expected: expectedNum, ...(locator ? { locator } : {}) };
      }
      break;
    default:
      break;
  }

  if (!assertion) {
    return {
      diagnostic: {
        severity: 'warning',
        code: 'UNSUPPORTED_ASSERTION',
        line,
        message: `Line ${line}: Unsupported expect matcher ".${matcher.name}()" in "${truncate(raw)}"`,
        statement: truncate(raw),
      },
    };
  }

  return {
    action: {
      action: 'assert',
      ...(locator ? { locator } : {}),
      assertions: [assertion],
      line,
      raw,
    },
  };
}

function extractLocatorFromSegment(segment: CallSegment): Locator | undefined {
  const firstStr = readStringArg(segment.args[0]);
  switch (segment.name) {
    case 'locator':
      return firstStr ? parseLocatorString(firstStr) : undefined;
    case 'getByRole': {
      if (!firstStr) return undefined;
      const opts = readObjectArg(segment.args[1]);
      const nameVal = opts ? readStringArg(opts.name) : undefined;
      const escapedName = nameVal ? nameVal.replace(/"/g, '\\"') : undefined;
      return {
        type: 'role' as LocatorType,
        value: escapedName ? `${firstStr}[name="${escapedName}"]` : firstStr,
      };
    }
    case 'getByText':
      return firstStr ? { type: 'text', value: firstStr } : undefined;
    case 'getByLabel':
      return firstStr ? { type: 'label', value: firstStr } : undefined;
    case 'getByTestId':
      return firstStr ? { type: 'test-id', value: firstStr } : undefined;
    case 'getByPlaceholder': {
      if (!firstStr) return undefined;
      const escaped = firstStr.replace(/"/g, '\\"');
      return { type: 'css', value: `[placeholder="${escaped}"]` };
    }
    default:
      return undefined;
  }
}

export function parseLocatorString(locatorStr: string): Locator {
  if (locatorStr.startsWith('role=')) return { type: 'role', value: locatorStr.substring(5) };
  if (locatorStr.startsWith('text=')) return { type: 'text', value: locatorStr.substring(5) };
  if (locatorStr.startsWith('label=')) return { type: 'label', value: locatorStr.substring(6) };
  if (locatorStr.startsWith('data-testid=')) {
    return { type: 'test-id', value: locatorStr.substring('data-testid='.length) };
  }
  if (locatorStr.startsWith('testid=')) {
    return { type: 'test-id', value: locatorStr.substring('testid='.length) };
  }
  if (locatorStr.startsWith('//') || locatorStr.startsWith('./')) {
    return { type: 'xpath', value: locatorStr };
  }
  if (
    locatorStr.startsWith('#') ||
    locatorStr.startsWith('.') ||
    locatorStr.startsWith('[') ||
    /^[a-zA-Z][\w-]*\[[^\]]+\]$/.test(locatorStr)
  ) {
    return { type: 'css', value: locatorStr };
  }
  return { type: 'text', value: locatorStr };
}

function mapPlaywrightMethod(method: string): ActionType | undefined {
  const methodMap: Record<string, ActionType> = {
    click: 'click',
    fill: 'fill',
    check: 'check',
    selectOption: 'select',
    hover: 'hover',
    press: 'press',
    waitFor: 'wait',
  };
  return methodMap[method];
}

function stripLeadingModifiers(text: string): string {
  return text.replace(/^(?:await\s+)+/, '').trim();
}

function splitStatements(script: string, diagnostics: ScriptParseDiagnostic[]): StatementSlice[] {
  const statements: StatementSlice[] = [];
  let i = 0;
  let line = 1;
  let stmtStartLine = 1;
  let buffer = '';
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) {
      statements.push({ text: trimmed, line: stmtStartLine });
    }
    buffer = '';
  };

  while (i < script.length) {
    const ch = script[i]!;
    const next = script[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < script.length && script[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const commentStartLine = line;
      i += 2;
      let closed = false;
      while (i < script.length) {
        if (script[i] === '\n') line += 1;
        if (script[i] === '*' && script[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        diagnostics.push({
          severity: 'error',
          code: 'UNTERMINATED_COMMENT',
          line: commentStartLine,
          message: `Line ${commentStartLine}: Unterminated block comment`,
        });
      }
      continue;
    }

    // String literal ('...', "...", `...`)
    if (ch === "'" || ch === '"' || ch === '`') {
      if (!buffer.trim()) stmtStartLine = line;
      const quote = ch;
      const stringStartLine = line;
      buffer += ch;
      i += 1;
      let closed = false;
      while (i < script.length) {
        const sc = script[i]!;
        if (sc === '\n') line += 1;
        buffer += sc;
        if (sc === '\\' && i + 1 < script.length) {
          i += 1;
          buffer += script[i]!;
          if (script[i] === '\n') line += 1;
          i += 1;
          continue;
        }
        if (sc === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        diagnostics.push({
          severity: 'error',
          code: 'UNTERMINATED_STRING',
          line: stringStartLine,
          message: `Line ${stringStartLine}: Unterminated string literal`,
        });
      }
      continue;
    }

    if (ch === '\n') {
      line += 1;
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        // Only flush on newline when the buffer looks like a complete statement
        const trimmed = buffer.trim();
        if (trimmed && !trimmed.endsWith('.') && !trimmed.endsWith(',')) {
          flush();
        } else if (trimmed) {
          buffer += ' ';
        }
      } else {
        buffer += ' ';
      }
      i += 1;
      continue;
    }

    if (ch === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      flush();
      i += 1;
      continue;
    }

    if (!buffer.trim() && /\S/.test(ch)) {
      stmtStartLine = line;
    }

    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;

    buffer += ch;
    i += 1;
  }

  flush();
  return statements;
}

function parseCallChain(rawExpr: string): CallSegment[] | null {
  const expr = stripLeadingModifiers(rawExpr.trim());
  const segments: CallSegment[] = [];
  let i = 0;

  while (i < expr.length) {
    while (i < expr.length && /\s/.test(expr[i]!)) i += 1;
    if (i >= expr.length) break;

    if (segments.length > 0) {
      if (expr[i] !== '.') {
        return null;
      }
      i += 1;
      while (i < expr.length && /\s/.test(expr[i]!)) i += 1;
    }

    const nameStart = i;
    while (i < expr.length && /[A-Za-z0-9_$]/.test(expr[i]!)) i += 1;
    const name = expr.slice(nameStart, i);
    if (!name) return null;

    while (i < expr.length && /\s/.test(expr[i]!)) i += 1;

    if (expr[i] === '(') {
      const closeIndex = findMatchingDelimiter(expr, i, '(', ')');
      if (closeIndex < 0) return null;
      const argsContent = expr.slice(i + 1, closeIndex);
      const args = splitTopLevel(argsContent, ',').map(parseArg);
      segments.push({ name, args });
      i = closeIndex + 1;
    } else {
      segments.push({ name, args: [] });
    }
  }

  return segments.length > 0 ? segments : null;
}

function parseArg(rawArg: string): ParsedArg {
  const trimmed = stripLeadingModifiers(rawArg.trim());
  if (!trimmed) return { kind: 'raw', raw: '' };

  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
  ) {
    return { kind: 'string', value: unescapeQuotedString(trimmed.slice(1, -1)) };
  }

  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'number', value: Number(trimmed) };
  }

  if (trimmed === 'true' || trimmed === 'false') {
    return { kind: 'boolean', value: trimmed === 'true' };
  }

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1);
    const properties: Record<string, ParsedArg> = {};
    for (const entry of splitTopLevel(inner, ',')) {
      const colonIdx = findTopLevelColon(entry);
      if (colonIdx <= 0) continue;
      const rawKey = entry.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '');
      const rawValue = entry.slice(colonIdx + 1).trim();
      if (rawKey) {
        properties[rawKey] = parseArg(rawValue);
      }
    }
    return { kind: 'object', properties };
  }

  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
    return { kind: 'identifier', name: trimmed };
  }

  if (trimmed.startsWith('page.') || trimmed.startsWith('expect(')) {
    const nestedChain = parseCallChain(trimmed);
    if (nestedChain) {
      return { kind: 'call', chain: nestedChain, raw: trimmed };
    }
  }

  return { kind: 'raw', raw: trimmed };
}

function findMatchingDelimiter(
  text: string,
  startIndex: number,
  open: string,
  close: string
): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string, separator: string): string[] {
  const result: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === separator && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const part = text.slice(start, i).trim();
      if (part) result.push(part);
      start = i + 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

function findTopLevelColon(text: string): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === ':' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function unescapeQuotedString(value: string): string {
  return value.replace(/\\(['"`\\nrt])/g, (_match, escaped: string) => {
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return escaped;
    }
  });
}

function readStringArg(arg?: ParsedArg): string | undefined {
  return arg?.kind === 'string' ? arg.value : undefined;
}

function readNumberArg(arg?: ParsedArg): number | undefined {
  return arg?.kind === 'number' && Number.isFinite(arg.value) ? arg.value : undefined;
}

function readObjectArg(arg?: ParsedArg): Record<string, ParsedArg> | undefined {
  return arg?.kind === 'object' ? arg.properties : undefined;
}

function missingArgDiagnostic(
  line: number,
  raw: string,
  target: string,
  expectedArg: string
): ScriptParseDiagnostic {
  return {
    severity: 'warning',
    code: 'MISSING_ARGUMENT',
    line,
    message: `Line ${line}: ${target} is missing literal ${expectedArg} argument in "${truncate(raw)}"`,
    statement: truncate(raw),
  };
}

function truncate(text: string, maxLength = 100): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}
