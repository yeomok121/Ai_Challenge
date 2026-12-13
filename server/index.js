import { createApp } from './app.js';

const port = Number(process.env.PORT || 5173);
createApp().listen(port, process.env.HOST || '127.0.0.1', () => console.log('학습 미리보기 서버가 준비됐어요.'));
