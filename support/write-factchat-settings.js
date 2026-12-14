import { parseEnv } from 'node:util';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { gatewayConfig } from '../server/tutor.js';

const names = ['FACTCHAT_BASE_URL', 'FACTCHAT_CHATBOT_ID', 'FACTCHAT_API_KEY'];
const tempFile = `.env.setup-${randomUUID()}.tmp`;

try {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  const values = JSON.parse(stdin.trim());
  if (!gatewayConfig(values)) {
    throw new Error('Check the HTTPS Gateway URL, chatbot ID, and API key.');
  }
  const lines = names.map(name => {
    const value = values[name];
    for (const quote of ["'", '"', '`']) {
      const line = `${name}=${quote}${value}${quote}`;
      if (parseEnv(line)[name] === value) return line;
    }
    throw new Error('A connection value cannot be written safely to .env.');
  });
  const previous = await readFile('.env', 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const oldValues = parseEnv(previous);
  const remaining = previous.replace(/^\s*(?:export[ \t]+)?(?:FACTCHAT_BASE_URL|FACTCHAT_CHATBOT_ID|FACTCHAT_API_KEY)[ \t]*=[^\r\n]*$/gm, '');
  const output = `${remaining.trimEnd()}\n${lines.join('\n')}\n`.trimStart();
  const newValues = parseEnv(output);
  if (names.some(name => newValues[name] !== values[name]) ||
      Object.keys(oldValues).some(name => !names.includes(name) && oldValues[name] !== newValues[name])) {
    throw new Error('Existing .env syntax prevented a safe update. Review the file and retry.');
  }
  await writeFile(tempFile, output, { flag: 'wx', mode: 0o600 });
  await rename(tempFile, '.env');
  console.log('FactChat settings saved. Starting the app...');
} catch (error) {
  await unlink(tempFile).catch(() => {});
  console.error(error instanceof SyntaxError ? 'Could not read the connection settings.' : error.message);
  process.exitCode = 1;
}
