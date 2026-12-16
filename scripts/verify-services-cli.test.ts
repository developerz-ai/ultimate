// Exercise the gate service preflight through the CLI with isolated listeners.
import { describe, expect, test } from 'bun:test';
import { chmod, cp, mkdtemp, rm, symlink } from 'node:fs/promises'; // why: Bun has no temp tree primitives.
import { tmpdir } from 'node:os'; // why: Bun has no temp directory API.
import { join } from 'node:path'; // why: Bun has no path join API.
import { gateServicesProject } from './lib/gate-services-env';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

describe('CLI · shifted gate service ownership', () => {
  test.each([
    [true, false],
    [false, false],
    [true, true],
  ])(
    'a listener owned by this checkout: %s, remote: %s',
    async (owned, remote) => {
      const dir = await mkdtemp(join(tmpdir(), 'ultimate,verify-owner-'));
      const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
      try {
        await cp(join(repoRoot(), 'scripts'), join(dir, 'scripts'), { recursive: true });
        await cp(join(repoRoot(), 'tsconfig.base.json'), join(dir, 'tsconfig.base.json'));
        await symlink(join(repoRoot(), 'packages'), join(dir, 'packages'), 'dir');
        await symlink(join(repoRoot(), 'node_modules'), join(dir, 'node_modules'), 'dir');
        const port = listener.port;
        await Bun.write(
          join(dir, remote ? 'docker/.remote-gate.env' : 'docker/gate-services.env'),
          `TEST_DATABASE_URL=postgres://u:p@127.0.0.1:${port}/db\n`,
        );
        await Bun.write(
          join(
            dir,
            remote ? 'docker/.remote-gate.override.yml' : 'docker/.local-gate.override.yml',
          ),
          `services:\n  postgres:\n    ports: !override\n      - '127.0.0.1:${port}:5432'\n`,
        );
        const row = {
          ID: 'container-id',
          Project: remote ? 'ultimate-remote-gate' : gateServicesProject(dir),
          Labels: `com.docker.compose.project.working_dir=${owned ? dir : `${dir}-foreign`}/docker`,
          State: 'running',
          Health: 'healthy',
          Publishers: [{ PublishedPort: port }],
        };
        const docker = join(dir, 'bin/docker');
        const inspection = [
          {
            Config: {
              Labels: {
                'com.docker.compose.project.working_dir': `${owned ? dir : `${dir}-foreign`}/docker`,
              },
            },
          },
        ];
        await Bun.write(
          docker,
          `#!/bin/sh\nif [ "$1" = inspect ]; then\n  printf '%s\\n' '${JSON.stringify(inspection)}'\nelse\n  printf '%s\\n' '${JSON.stringify(row)}'\nfi\n`,
        );
        await chmod(docker, 0o755);
        const bun = join(dir, 'bin/bun');
        await Bun.write(bun, '#!/bin/sh\nexit 0\n');
        await chmod(bun, 0o755);
        const proc = Bun.spawn(
          [process.execPath, 'run', join(dir, 'scripts/verify.ts'), '--only', 'live', '--json'],
          {
            cwd: dir,
            env: {
              ...Bun.env,
              ...(remote ? { TEST_DATABASE_URL: `postgres://u:p@127.0.0.1:${port}/db` } : {}),
              PATH: `${join(dir, 'bin')}:${Bun.env['PATH'] ?? ''}`,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (owned) {
          expect(stdout).not.toContain('X_GATE_SERVICES_UNAVAILABLE');
          expect(stderr).toContain('"step":"live"');
        } else {
          expect(code).not.toBe(0);
          expect(stdout).toContain('X_GATE_SERVICES_UNAVAILABLE');
          expect(stdout).toContain(String(port));
        }
      } finally {
        listener.stop();
        await rm(dir, { recursive: true, force: true });
      }
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
