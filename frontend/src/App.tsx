import { useState } from 'react';
import { SessionManager } from './components/SessionManager';
import { Chat } from './components/Chat';
import { Workspace } from './components/Workspace';
import type { Message } from './types';

function App() {
  const [messages, setMessages] = useState<Message[]>([]);;

  const handleAddMessage = (msg: Message) => {
    setMessages(prev => [...prev, msg]);
  };

  const handleAppendMessage = (id: string, chunk: string) => {
    setMessages(prev => prev.map(m => 
      m.id === id ? { ...m, content: m.content + chunk } : m
    ));
  };

  const handleUpdateMessage = (id: string, newContent: string) => {
    setMessages(prev => prev.map(m => 
      m.id === id ? { ...m, content: newContent } : m
    ));
  };

  const handleLoadSession = (loadedMessages: Message[]) => {
    setMessages(loadedMessages);
  };

  const handleClearSession = () => {
    setMessages([]);
  };

  return (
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
      />
      <Workspace />
    </div>
  );
}

export default App;
