import { useState, useEffect } from 'react';
import { Save, Trash2, FolderOpen, Plus, Pencil } from 'lucide-react';
import type { Session, Message } from '../types';

interface SessionManagerProps {
  currentMessages: Message[];
  onLoadSession: (messages: Message[]) => void;
  onClearSession: () => void;
}

export function SessionManager({ currentMessages, onLoadSession, onClearSession }: SessionManagerProps) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const sessionsStorageKey = 'gemini_sessions';
  const activeSessionStorageKey = 'gemini_active_session_id';

  const persistSessions = (nextSessions: Session[]) => {
    setSessions(nextSessions);
    localStorage.setItem(sessionsStorageKey, JSON.stringify(nextSessions));
  };

  useEffect(() => {
    const saved = localStorage.getItem(sessionsStorageKey);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          setSessions(parsed);

          const preferredId = localStorage.getItem(activeSessionStorageKey);
          const preferredSession = preferredId
            ? parsed.find((session: Session) => session.id === preferredId)
            : null;
          const fallbackSession = [...parsed]
            .sort((a: Session, b: Session) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))[0];
          const sessionToLoad = preferredSession || fallbackSession || null;

          if (sessionToLoad) {
            setActiveSessionId(sessionToLoad.id);
            onLoadSession(sessionToLoad.messages || []);
          } else {
            onClearSession();
          }
        }
      } catch {
        localStorage.removeItem(sessionsStorageKey);
        localStorage.removeItem(activeSessionStorageKey);
        onClearSession();
      }
    } else {
      onClearSession();
    }

    setIsLoaded(true);
  }, []);

  useEffect(() => {
    if (!isLoaded) {
      return;
    }

    if (activeSessionId) {
      localStorage.setItem(activeSessionStorageKey, activeSessionId);
      return;
    }

    localStorage.removeItem(activeSessionStorageKey);
  }, [activeSessionId, activeSessionStorageKey, isLoaded]);

  useEffect(() => {
    if (!isLoaded || !activeSessionId) {
      return;
    }

    setSessions(prev => {
      const index = prev.findIndex(s => s.id === activeSessionId);
      if (index === -1) {
        return prev;
      }

      const existing = prev[index];
      if (JSON.stringify(existing.messages) === JSON.stringify(currentMessages)) {
        return prev;
      }

      const updated = [...prev];
      updated[index] = {
        ...existing,
        messages: currentMessages,
        updatedAt: Date.now()
      };
      localStorage.setItem(sessionsStorageKey, JSON.stringify(updated));
      return updated;
    });
  }, [activeSessionId, currentMessages, isLoaded, sessionsStorageKey]);

  const saveSession = () => {
    if (currentMessages.length === 0) return;

    if (activeSessionId) {
      const updated = sessions.map(session => (
        session.id === activeSessionId
          ? { ...session, messages: currentMessages, updatedAt: Date.now() }
          : session
      ));
      persistSessions(updated);
      return;
    }

    const newSession: Session = {
      id: Date.now().toString(),
      name: `Session ${new Date().toLocaleString()}`,
      messages: currentMessages,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    const updated = [newSession, ...sessions];
    persistSessions(updated);
    setActiveSessionId(newSession.id);
  };

  const deleteSession = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const updated = sessions.filter(s => s.id !== id);
    persistSessions(updated);
    if (activeSessionId === id) {
      setActiveSessionId(null);
    }
  };

  const renameSession = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const target = sessions.find(s => s.id === id);
    if (!target) {
      return;
    }

    const nextName = window.prompt('Rename session', target.name)?.trim();
    if (!nextName || nextName === target.name) {
      return;
    }

    const updated = sessions.map(session => (
      session.id === id ? { ...session, name: nextName, updatedAt: Date.now() } : session
    ));
    persistSessions(updated);
  };

  const handleLoadSession = (session: Session) => {
    setActiveSessionId(session.id);
    onLoadSession(session.messages);
  };

  const handleNewSession = () => {
    setActiveSessionId(null);
    onClearSession();
  };

  return (
    <div className="sidebar">
      <div className="header">
        <h2>Sessions</h2>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button onClick={saveSession} title="Save current session">
            <Save size={16} />
          </button>
          <button onClick={handleNewSession} title="New session" className="primary">
            <Plus size={16} />
          </button>
        </div>
      </div>
      <div className="scrollable">
        <ul className="session-list">
          {sessions.length === 0 ? (
            <div className="widget-item-sub" style={{ textAlign: 'center' }}>No saved sessions</div>
          ) : (
            sessions.map(session => (
              <li
                key={session.id}
                className={`session-item ${activeSessionId === session.id ? 'active' : ''}`}
                onClick={() => handleLoadSession(session)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <FolderOpen size={16} className="widget-item-sub" />
                  <span style={{ fontSize: '14px' }}>{session.name}</span>
                </div>
                <div className="session-actions">
                  <button
                    style={{ padding: '4px 8px' }}
                    onClick={(e) => renameSession(session.id, e)}
                    title="Rename session"
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    className="danger"
                    style={{ padding: '4px 8px' }}
                    onClick={(e) => deleteSession(session.id, e)}
                    title="Delete session"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </li>
            ))
          )}
        </ul>
      </div>
    </div>
  );
}
