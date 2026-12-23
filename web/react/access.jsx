import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

const messages = {
  pending: ['正在打开工作台', '正在验证分享链接…'],
  invalid: ['分享链接不可用', '链接可能已到期、被撤销或不完整。请联系分享者重新创建链接。'],
  offline: ['暂时无法连接', '请确认能够访问局域网服务，然后重新打开分享者提供的完整链接。'],
};

function AccessPage() {
  const [phase, setPhase] = useState('pending');
  useEffect(() => {
    window.shareLoginResult.then(setPhase);
  }, []);
  const [title, text] = messages[phase];
  return <>
    <div className="mark" aria-hidden="true">FL</div>
    <h1 id="title">{title}</h1>
    <p id="message" role="status" aria-live="polite">{text}</p>
    <a href="./">查看只读看板</a>
  </>;
}

createRoot(document.getElementById('root')).render(<AccessPage />);
