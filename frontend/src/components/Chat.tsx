import { useState, useRef, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import { SendHorizontal } from 'lucide-react';
import { io, Socket } from 'socket.io-client';
import type { Message, ToolCall } from '../types';
import { ToolPrompt } from './ToolPrompt';

interface ChatProps {
  messages: Message[];
  onAddMessage: (msg: Message) => void;
  onUpdateMessage: (id: string, newContent: string) => void;
  onAppendMessage: (id: string, chunk: string) => void;
}

interface ChatDonePayload {
  code?: number | null;
  reason?: string;
}

interface ChatErrorPayload {
  message?: string;
  detail?: string;
  timestamp?: string;
}

export function Chat({ messages, onAddMessage, onUpdateMessage, onAppendMessage }: ChatProps) {
  const [input, setInput] = useState('');
  const [activeToolCall, setActiveToolCall] = useState<ToolCall | null>(null);
  const [connectionState, setConnectionState] = useState<'connected' | 'reconnecting' | 'offline'>('offline');
  const scrollRef = useRef<HTMLDivElement>(null);
  const socketRef = useRef<Socket | null>(null);
  const currentAiMsgIdRef = useRef<string | null>(null);
  const wasDisconnectedRef = useRef(false);
  const reconnectInFlightRef = useRef(false);
  const reconnectMessageIdRef = useRef<string | null>(null);
  const reconnectTickerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectDotCountRef = useRef(1);

  useEffect(() => {
    const addSystemMessage = (content: string) => {
      onAddMessage({
        id: Date.now().toString(),
        role: 'system',
        content,
        timestamp: Date.now()
      });
    };

    const stopReconnectTicker = () => {
      if (reconnectTickerRef.current) {
        clearInterval(reconnectTickerRef.current);
        reconnectTickerRef.current = null;
      }
      reconnectDotCountRef.current = 1;
    };

    const ensureReconnectMessage = () => {
      if (!reconnectMessageIdRef.current) {
        const msgId = `${Date.now()}-reconnect`;
        reconnectMessageIdRef.current = msgId;
        onAddMessage({
          id: msgId,
          role: 'system',
          content: '[Socket] Reconnecting.',
          timestamp: Date.now()
        });
      }

      if (reconnectTickerRef.current) {
        return;
      }

      reconnectTickerRef.current = setInterval(() => {
        const msgId = reconnectMessageIdRef.current;
        if (!msgId) {
          return;
        }

        const dots = '.'.repeat(reconnectDotCountRef.current);
        onUpdateMessage(msgId, `[Socket] Reconnecting${dots}`);
        reconnectDotCountRef.current = (reconnectDotCountRef.current % 3) + 1;
      }, 550);
    };

    const backendUrl = 'http://localhost:31337';

    // Initialize Socket connection with reconnection enabled.
    socketRef.current = io(backendUrl, {
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      timeout: 5000
    });

    socketRef.current.on('chat_stream', (data: string) => {
      if (!currentAiMsgIdRef.current) {
        // Create new AI message bubble if one doesn't exist
        const newId = Date.now().toString();
        currentAiMsgIdRef.current = newId;
        onAddMessage({
          id: newId,
          role: 'assistant',
          content: data,
          timestamp: Date.now()
        });
      } else {
        // Append to existing bubble
        onAppendMessage(currentAiMsgIdRef.current, data);
      }
    });

    socketRef.current.on('tool_request', (toolCall: ToolCall) => {
      setActiveToolCall(toolCall);
      currentAiMsgIdRef.current = null; // Next text creates a new bubble
    });

    socketRef.current.on('chat_error', (error: ChatErrorPayload) => {
      const ts = error?.timestamp ? ` [${new Date(error.timestamp).toLocaleTimeString()}]` : '';
      const message = error?.message || 'Unknown backend error';
      const detail = error?.detail ? `\n${error.detail}` : '';
      addSystemMessage(`[Backend Error${ts}] ${message}${detail}`);
      currentAiMsgIdRef.current = null;
    });

    socketRef.current.on('connect_error', (err) => {
      setConnectionState('reconnecting');
      ensureReconnectMessage();
      if (!wasDisconnectedRef.current) {
        addSystemMessage(`[Socket Error] Failed to connect to backend: ${err.message}`);
        wasDisconnectedRef.current = true;
      }
      currentAiMsgIdRef.current = null;
    });

    socketRef.current.on('connect', () => {
      setConnectionState('connected');
      reconnectInFlightRef.current = false;
      stopReconnectTicker();

      if (reconnectMessageIdRef.current) {
        onUpdateMessage(reconnectMessageIdRef.current, '[Socket] Reconnected to backend.');
        reconnectMessageIdRef.current = null;
      } else if (wasDisconnectedRef.current) {
        addSystemMessage('[Socket] Reconnected to backend.');
      }
      wasDisconnectedRef.current = false;
    });

    socketRef.current.on('disconnect', (reason) => {
      setConnectionState('reconnecting');
      if (!wasDisconnectedRef.current) {
        addSystemMessage(`[Socket] Disconnected from backend (${reason})`);
      }
      ensureReconnectMessage();
      wasDisconnectedRef.current = true;
      currentAiMsgIdRef.current = null;

      // For explicit server-side disconnects, socket.io does not always auto-reconnect.
      if (reason === 'io server disconnect') {
        socketRef.current?.connect();
      }
    });

    socketRef.current.on('chat_done', (payload: ChatDonePayload) => {
      currentAiMsgIdRef.current = null;
      if (!payload?.reason) return;

      if (payload.reason === 'send_request_error' || payload.reason === 'missing_connection') {
        addSystemMessage(`[Backend] Request ended early (${payload.reason}).`);
      }
    });

    const reconnectPoll = setInterval(async () => {
      const socket = socketRef.current;
      if (!socket || socket.connected || reconnectInFlightRef.current) {
        return;
      }

      setConnectionState('reconnecting');
      ensureReconnectMessage();

      reconnectInFlightRef.current = true;

      try {
        const health = await fetch(`${backendUrl}/api/usage`, { method: 'GET' });
        if (health.ok && !socket.connected) {
          socket.connect();
        }
      } catch {
        // Backend still unavailable; keep polling.
      } finally {
        reconnectInFlightRef.current = false;
      }
    }, 5000);

    return () => {
      clearInterval(reconnectPoll);
      stopReconnectTicker();
      socketRef.current?.disconnect();
    };
  }, []);

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, activeToolCall]);

  const handleSend = () => {
    if (!input.trim() || activeToolCall) return;

    const userMsg: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: input.trim(),
      timestamp: Date.now()
    };

    onAddMessage(userMsg);
    socketRef.current?.emit('chat_message', input.trim());
    setInput('');
    currentAiMsgIdRef.current = null; // Ensure AI starts a new bubble
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleToolConfirm = () => {
    if (!activeToolCall) return;
    setActiveToolCall({ ...activeToolCall, status: 'approved' });
    socketRef.current?.emit('tool_response', { id: activeToolCall.id, status: 'approved' });
    setActiveToolCall(null);
  };

  const handleToolDeny = () => {
    if (!activeToolCall) return;
    setActiveToolCall({ ...activeToolCall, status: 'denied' });
    socketRef.current?.emit('tool_response', { id: activeToolCall.id, status: 'denied' });
    setActiveToolCall(null);
  };

  return (
    <div className="main-content">
      <div className="header">
        <h2>Command Center</h2>
        <span className={`chat-connection-badge ${connectionState}`}>
          {connectionState === 'connected' ? 'Connected' : connectionState === 'reconnecting' ? 'Reconnecting' : 'Offline'}
        </span>
      </div>
      
      <div className="scrollable" ref={scrollRef}>
        {messages.length === 0 && (
          <div style={{ textAlign: 'center', color: 'var(--text-muted)', marginTop: '40px' }}>
            <p>Welcome to the Gemini CLI Command Center.</p>
            <p>Type a message below to start.</p>
          </div>
        )}

        {messages.map(msg => (
          <div key={msg.id} className={`message ${msg.role}`}>
            <div className="message-bubble">
              {msg.role === 'system' ? (
                msg.content
              ) : (
                <ReactMarkdown>{msg.content}</ReactMarkdown>
              )}
            </div>
          </div>
        ))}

        {activeToolCall && (
          <div className="message assistant">
             <ToolPrompt 
               toolCall={activeToolCall} 
               onConfirm={handleToolConfirm} 
               onDeny={handleToolDeny} 
             />
          </div>
        )}
      </div>

      <div className="chat-input-area">
        <div className="chat-input-wrapper">
          <textarea
            className="chat-input"
            placeholder="Type a command or query... (Shift+Enter for new line)"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={activeToolCall !== null}
          />
          <button 
            className="primary" 
            onClick={handleSend}
            disabled={!input.trim() || activeToolCall !== null}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '48px' }}
          >
            <SendHorizontal size={20} />
          </button>
        </div>
      </div>
    </div>
  );
}
