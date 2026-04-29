import { useState } from 'react';
import { SessionManager } from './components/SessionManager';
import { Chat } from './components/Chat';
import { Workspace } from './components/Workspace';
import type { Message } from './types';

function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [connectionState, setConnectionState] = useState<'connected' | 'reconnecting' | 'offline'>('offline');

  const handleAddMessage = (msg: Message) => {
    setMessages(prev => [...prev, msg]);
  };

  const handleAppendMessage = (id: string, chunk: string) => {
    setMessages(prev => prev.map(m => 
      m.id === id ? { ...m, content: m.content + chunk } : m
    ));
  };

  const handleUpdateMessage = (id: string, patch: Partial<Message>) => {
    setMessages(prev => prev.map(m => 
      m.id === id ? { ...m, ...patch } : m
    ));
  };

  const handleUpdateMessageMeta = (id: string, metaPatch: NonNullable<Message['meta']>) => {
    setMessages(prev => prev.map(m => 
      m.id === id
        ? {
            ...m,
            meta: {
              ...(m.meta || {}),
              ...metaPatch
            }
          }
        : m
    ));
  };

  const handleLoadSession = (loadedMessages: Message[]) => {
    setMessages(loadedMessages);
  };

  const handleClearSession = () => {
    setMessages([]);
  };

  return (
    <div className="app-shell">
      <header className="app-topbar">
        <div>
          <p className="app-kicker">Executive Console</p>
          <h1>Gemini Command Center</h1>
        </div>
        <div className="app-topbar-meta">
          <span className="app-meta-chip">Session Messages: {messages.length}</span>
        </div>
      </header>

      <div className="layout">
        <SessionManager
          currentMessages={messages}
          onLoadSession={handleLoadSession}
          onClearSession={handleClearSession}
        />
        <Chat
          messages={messages}
          onAddMessage={handleAddMessage}
          onUpdateMessage={handleUpdateMessage}
          onAppendMessage={handleAppendMessage}
          onUpdateMessageMeta={handleUpdateMessageMeta}
          onConnectionStateChange={setConnectionState}
        />
        <Workspace connectionState={connectionState} />
      </div>
    </div>
  );
}

export default App;
