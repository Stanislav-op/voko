// `pnpm dev`: on the first run writes a .env with development settings, starts the development
// database with Docker when nothing answers at DATABASE_URL, then runs the API and the web app.
import { execSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';

if (!existsSync('.env')) {
  writeFileSync(
    '.env',
    [
      'NODE_ENV=development',
      'PUBLIC_ORIGINS=http://localhost:5173',
      'DATABASE_URL=postgres://dev:dev@127.0.0.1:5432/dev',
      `SERVER_PEPPER=${randomBytes(32).toString('base64')}`,
      'FAKE_PAYMENTS=true',
      '',
    ].join('\n'),
  );
  console.log('Created .env with development settings.');
}

const url = URL.parse(/^DATABASE_URL=(.*)$/m.exec(readFileSync('.env', 'utf8'))?.[1]?.trim() ?? '');
const host = url?.hostname || '127.0.0.1';
const port = Number(url?.port) || 5432;
const reachable = () =>
  new Promise((resolve) => {
    const socket = connect(port, host, () => resolve(socket.end() && true));
    socket.on('error', () => resolve(false));
  });

if (!(await reachable())) {
  try {
    execSync('docker compose -f docker-compose.dev.yml up -d --wait', { stdio: 'inherit' });
  } catch {
    console.error(`
No database answers at ${host}:${port}, and Docker couldn't start one. Check Docker with:
  docker info
"command not found": sudo pacman -S docker docker-compose (or install Docker Desktop).
"Cannot connect to the Docker daemon": sudo systemctl enable --now docker
"permission denied": sudo usermod -aG docker $USER, then log out and back in.`);
    process.exit(1);
  }
}

spawn('pnpm --parallel --filter @app/api --filter @app/web run dev', { stdio: 'inherit', shell: true }).on(
  'exit',
  (code) => process.exit(code ?? 0),
);
