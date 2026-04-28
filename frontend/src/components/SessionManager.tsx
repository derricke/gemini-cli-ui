import { useState, useEffect } from 'react';
import { Save, Trash2, FolderOpen, Plus } from 'lucide-react';
import type { Session, Message } from '../types';

interface SessionManagerProps {
  currentMessages: Message[];
  onLoadSession: (messages: Message[]) => void;
  onClearSession: () => void;
}

export function SessionManager({ currentMessages, onLoadSession, onClearSession }: SessionManagerProps) {
  const [sessions, setSessions] = useState<Session[]>([]);

  // Load saved sessions from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem('gemini_sessions');
    if (saved) {
      setSessions(JSON.parse(saved));
    }
  }, []);

  const saveSession = () => {
    if (currentMessages.length === 0) return;
    
    const newSession: Session = {
      id: Date.now().toString(),
      name: `Session ${new Date().toLocaleString()}`,
      messages: currentMessages,
      createdAt: Date.now()
    };

    const updated = [newSession, ...sessions];
    setSessions(updated);
    localStorage.setItem('gemini_sessions', JSON.stringify(updated));
  };

  const deleteSession = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const updated = sessions.filter(s => s.id !== id);
    setSessions(updated);
    localStorage.setItem('gemini_sessions', JSON.stringify(updated));
  };

  return (
    <div className="sidebar">
      <div className="header">
        <h2>Sessions</h2>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button onClick={saveSession} title="Save current session">
            <Save size={16} />
          </button>
          <button onClick={onClearSession} title="New session" className="primary">
            <Plus size={16} />
          </button>
        </div>
      </div>
      <div className="scrollable">
        <ul className="session-list">
          {sessions.length === 0 ? (
            <div className="widget-item-sub" style={{textAlign: 'center'}}>No saved sessions</div>
          ) : (
            sessions.map(session => (
              <li 
                key={session.id} 
                className="session-item"
                onClick={() => onLoadSession(session.messages)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <FolderOpen size={16} className="widget-item-sub" />
                  <span style={{ fontSize: '14px' }}>{session.name}</span>
                </div>
                <button 
                  className="danger" 
                  style={{ padding: '4px 8px' }}
                  onClick={(e) => deleteSession(session.id, e)}
                >
                  <Trash2 size={14} />
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
