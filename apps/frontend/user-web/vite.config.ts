/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { existsSync } from 'fs';
import path from 'path';

const readEnv = (...keys: string[]): string | undefined => {
  const configured = keys.find(
    (key) => typeof process.env[key] === 'string' && process.env[key]?.trim()
  );
  return configured ? process.env[configured]?.trim() : undefined;
};

const getProxyTarget = (
  service: string,
  defaultPort: number,
  hostEnvKeys: string[] = [],
  portEnvKeys: string[] = []
): string => {
  const host = readEnv(...hostEnvKeys) || (process.env.DOCKER_ENV ? service : 'localhost');
  const port = readEnv(...portEnvKeys) || String(defaultPort);
  return `http://${host}:${port}`;
};

const resolveDependencyEntry = (relativePath: string): string => {
  const localPath = path.resolve(__dirname, relativePath);
  if (existsSync(localPath)) {
    return localPath;
  }
  return path.resolve(__dirname, '../../../', relativePath);
};


const resolveWorkspacePath = (mountedPath: string, repoRelativePath: string): string => {
  if (existsSync(mountedPath)) {
    return mountedPath;
  }
  return path.resolve(__dirname, repoRelativePath);
};

const resolveUserCoreRootEntry = (): string =>
  resolveWorkspacePath('/workspace/packages/user-core', '../../../packages/user-core');

const resolveUserCoreSourceEntry = (): string =>
  resolveWorkspacePath(
    '/workspace/packages/user-core/src/index.ts',
    '../../../packages/user-core/src/index.ts'
  );

const resolveUserCoreEntry = (): string => {
  const sourceEntry = resolveUserCoreSourceEntry();
  if (existsSync(sourceEntry)) {
    return sourceEntry;
  }

  const dockerDistEntry = resolveDependencyEntry('./node_modules/@ops/user-core/dist/index.js');
  if (existsSync(dockerDistEntry)) {
    return dockerDistEntry;
  }

  return sourceEntry;
};

const resolveChatWebEntry = (): string => path.resolve(__dirname, '../shared/chat-web');
const resolveAppRootEntry = (): string => path.resolve(__dirname, '.');

export default defineConfig({
  plugins: [react()],
  assetsInclude: ['**/*.md'],
  optimizeDeps: {
    exclude: ['@ops/user-core', '@ops/backend-ai-chat-protocol', '@ops/backend-execution-core'],
    esbuildOptions: {
      preserveSymlinks: false,
    },
  },
  resolve: {
    preserveSymlinks: false,
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@chat-web': resolveChatWebEntry(),
      '@ops/user-core': resolveUserCoreEntry(),
      '@ops/backend-ai-chat-protocol': path.resolve(
        __dirname,
        '../../../packages/backend-contracts/ai-chat-protocol/src/index.ts'
      ),
      '@ops/backend-execution-core': path.resolve(
        __dirname,
        '../../../packages/backend-contracts/execution-core/src/index.ts'
      ),
      axios: resolveDependencyEntry('./node_modules/axios/index.js'),
      'zustand/vanilla': resolveDependencyEntry('./node_modules/zustand/vanilla.js'),
      'react-markdown': resolveDependencyEntry('./node_modules/react-markdown'),
      'remark-gfm': resolveDependencyEntry('./node_modules/remark-gfm'),
    },
  },
  server: {
    port: Number(readEnv('USER_WEB_PORT') || '5174'),
    host: '0.0.0.0',
    fs: {
      allow: [resolveAppRootEntry(), resolveChatWebEntry(), resolveUserCoreRootEntry()],
    },
    allowedHosts: true,
    headers: {
      'Cache-Control': 'no-store',
    },
    proxy: {
      '/api/auth': {
        target: getProxyTarget(
          'ops-platform',
          3001,
          ['AUTH_SERVICE_HOST', 'PLATFORM_HOST'],
          ['AUTH_PORT', 'PLATFORM_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/executions': {
        target: getProxyTarget(
          'ops-control-plane',
          3003,
          ['CONTROL_PLANE_HOST'],
          ['CONTROL_PLANE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/runtime-sessions': {
        target: getProxyTarget(
          'ops-session-broker',
          3002,
          ['SESSION_BROKER_HOST'],
          ['SESSION_BROKER_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/user-sandboxes': {
        target: getProxyTarget(
          'ops-session-broker',
          3002,
          ['SESSION_BROKER_HOST'],
          ['SESSION_BROKER_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
        headers: {
          'x-internal-auth':
            readEnv('INTERNAL_API_SHARED_SECRET', 'INTERNAL_API_SECRET') ||
            'ops_internal_shared_secret_change_me',
        },
      },
      '/api/schedules': {
        target: getProxyTarget(
          'ops-control-plane',
          3003,
          ['CONTROL_PLANE_HOST'],
          ['CONTROL_PLANE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/reminders': {
        target: getProxyTarget(
          'ops-control-plane', 3003, ['CONTROL_PLANE_HOST'], ['CONTROL_PLANE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/saved-skills': {
        target: getProxyTarget(
          'ops-control-plane',
          3003,
          ['CONTROL_PLANE_HOST'],
          ['CONTROL_PLANE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/reports': {
        target: getProxyTarget('ops-report', 3008, ['REPORT_HOST'], ['REPORT_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/report-templates': {
        target: getProxyTarget('ops-report', 3008, ['REPORT_HOST'], ['REPORT_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/skills': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/im-channels': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/user-connections': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/credentials': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/mcp-integrations': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/workspaces': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/workbench-todos': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/workbench-inbox': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/workbench-coordination': {
        target: getProxyTarget('ops-platform', 3001, ['PLATFORM_HOST'], ['PLATFORM_PORT']),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/notifications': {
        target: getProxyTarget(
          'ops-control-plane',
          3003,
          ['CONTROL_PLANE_HOST'],
          ['CONTROL_PLANE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/ai': {
        target: getProxyTarget(
          'ai-orchestrator',
          3007,
          ['AI_ORCHESTRATOR_HOST'],
          ['AI_ORCHESTRATOR_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/api/renders': {
        target: getProxyTarget(
          'carbone-engine',
          3009,
          ['CARBONE_ENGINE_HOST'],
          ['CARBONE_ENGINE_PORT', 'CARBONE_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api/, ''),
      },
      '/studio': {
        target: getProxyTarget(
          'carbone-engine',
          3009,
          ['CARBONE_ENGINE_HOST'],
          ['CARBONE_ENGINE_PORT', 'CARBONE_PORT']
        ),
        changeOrigin: true,
      },
      '/api/browser-runtime': {
        target: getProxyTarget(
          'ops-browser-worker',
          3004,
          ['BROWSER_WORKER_HOST'],
          ['BROWSER_WORKER_PORT']
        ),
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/api\/browser-runtime/, '/browser'),
        headers: {
          'x-internal-auth':
            readEnv('INTERNAL_API_SHARED_SECRET', 'INTERNAL_API_SECRET') ||
            'ops_internal_shared_secret_change_me',
        },
      },
      '/browser/artifacts': {
        target: getProxyTarget(
          'ops-browser-worker',
          3004,
          ['BROWSER_WORKER_HOST'],
          ['BROWSER_WORKER_PORT']
        ),
        changeOrigin: true,
        headers: {
          'x-internal-auth':
            readEnv('INTERNAL_API_SHARED_SECRET', 'INTERNAL_API_SECRET') ||
            'ops_internal_shared_secret_change_me',
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: process.env.VITE_SOURCEMAP === 'true',
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom', 'react-query', 'zustand'],
          'vendor-antd': ['antd'],
          'vendor-antd-icons': ['@ant-design/icons'],
          'vendor-markdown': ['react-markdown', 'remark-gfm'],
        },
      },
    },
  },
  test: {
    globals: true,
    environment: 'node',
    server: {
      deps: {
        inline: [/@ops\/user-core/],
      },
    },
  },
});
