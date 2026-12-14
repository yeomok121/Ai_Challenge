import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { createServer } from 'node:http';

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`명령이 종료됐어요 (코드 ${code}).`)));
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function start() {
  const marker = 'node_modules/.catchup-install';
  const fingerprint = createHash('sha256')
    .update(await readFile('package-lock.json')).update(process.versions.node).digest('hex');
  const installed = await readFile(marker, 'utf8').catch(() => '');
  if (installed !== fingerprint || !existsSync('node_modules/express/package.json')) {
    console.log('처음 실행하는 데 필요한 패키지를 설치하고 있어요. 인터넷 연결이 필요해요.');
    if (process.platform === 'win32') {
      await run('cmd.exe', ['/d', '/c', 'npm ci --omit=dev --no-audit --no-fund']);
    } else {
      await run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund']);
    }
    await writeFile(marker, fingerprint);
  }
  if (!existsSync('.env')) await copyFile('.env.example', '.env', constants.COPYFILE_EXCL);

  const { createApp } = await import('../server/app.js');
  const server = createServer(createApp());
  try {
    await listen(server, 5173);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    await listen(server, 0);
  }
  const url = `http://127.0.0.1:${server.address().port}/`;
  const response = await fetch(new URL('/api/status', url));
  const { configured } = await response.json();
  console.log(`따라잡기 노트가 열렸어요. ${url}`);
  if (!configured) {
    console.log('팩트챗 연결 전에도 화면과 PDF 업로드를 확인할 수 있어요.');
    console.log('설명·채점까지 사용하려면 팩트챗 연결.cmd를 실행하거나 README의 연결 방법을 확인해 주세요.');
  }
  console.log('앱을 닫으려면 이 창에서 Ctrl+C를 누르세요.');
  if (process.platform === 'win32' && !process.argv.includes('--no-browser')) {
    try {
      await run('cmd.exe', ['/d', '/c', 'start', '""', url], { windowsHide: true });
    } catch {
      console.log(`브라우저 주소창에 ${url}을 입력해 주세요.`);
    }
  }
}

start().catch(error => {
  console.error(error.message);
  process.exit(1);
});
