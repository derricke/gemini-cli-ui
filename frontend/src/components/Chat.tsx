import { useState, useRef, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import { SendHorizontal } from 'lucide-react';
import { io, Socket } from 'socket.io-client';
import type { Message, ToolCall } from '../types';
import { ToolPrompt } from './ToolPrompt';

interface ChatProps {
  messages: Message[];
  onAddMessage: (msg: Message) => void;
  onUpdateMessage: (id: string, patch: Partial<Message>) => void;
  onAppendMessage: (id: string, chunk: string) => void;
  onUpdateMessageMeta: (id: string, metaPatch: NonNullable<Message['meta']>) => void;
  onConnectionStateChange?: (state: 'connected' | 'reconnecting' | 'offline') => void;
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

interface ChatMetaPayload {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

const formatTokens = (count: number) => {
  return new Intl.NumberFormat('en-US').format(count);
};

export function Chat({ messages, onAddMessage, onUpdateMessage, onAppendMessage, onUpdateMessageMeta, onConnectionStateChange }: ChatProps) {
  const [input, setInput] = useState('');
  const [activeToolCall, setActiveToolCall] = useState<ToolCall | null>(null);
  const [acpState, setAcpState] = useState<'ready' | 'connecting' | 'offline'>('connecting');
  const scrollRef = useRef<HTMLDivElement>(null);
  const socketRef = useRef<Socket | null>(null);
  const currentAiMsgIdRef = useRef<string | null>(null);
  const wasDisconnectedRef = useRef(false);
  const reconnectInFlightRef = useRef(false);
  const reconnectMessageIdRef = useRef<string | null>(null);
  const reconnectTickerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectDotCountRef = useRef(1);
  const pendingAssistantMetaRef = useRef<NonNullable<Message['meta']>>({});
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [skills, setSkills] = useState<string[]>([]);
  const [selectedSkill, setSelectedSkill] = useState('');

  const fetchSkills = useCallback(async () => {
    try {
      const res = await fetch('http://localhost:31337/api/workspace/skills');
      if (!res.ok) {
        return;
      }

      const data = await res.json();
      if (Array.isArray(data?.skills)) {
        setSkills(data.skills.filter((skill: unknown) => typeof skill === 'string' && skill.trim().length > 0));
      }
    } catch {
      // Backend may be unavailable during startup.
    }
  }, []);

  const streamStatusPrefixes = ['[Backend]', '[ContextCompression]', '[ACP STDERR]', '[Backend Warning]', '[Backend Error]'];

  const splitStatusFromStream = useCallback((raw: string) => {
    const normalized = raw.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const statusLines: string[] = [];
    const contentLines: string[] = [];
    let pendingLeadingBlankLines = 0;
    let hasContent = false;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        if (!hasContent) {
          pendingLeadingBlankLines += 1;
        } else {
          contentLines.push('');
        }
        continue;
      }

      const hasStatusPrefix = streamStatusPrefixes.some(prefix => trimmed.startsWith(prefix));
      if (!hasStatusPrefix) {
        if (!hasContent && pendingLeadingBlankLines > 0) {
          for (let i = 0; i < pendingLeadingBlankLines; i += 1) {
            contentLines.push('');
          }
          pendingLeadingBlankLines = 0;
        }
        hasContent = true;
        contentLines.push(line);
        continue;
      }

      const splitAt = trimmed.indexOf('. ');
      if (splitAt > 0) {
        const statusText = trimmed.slice(0, splitAt + 1).trim();
        const trailing = trimmed.slice(splitAt + 2).trim();
        statusLines.push(statusText);
        if (trailing) {
          contentLines.push(trailing);
        }
      } else {
        statusLines.push(trimmed);
      }
    }

    return {
      statusLines,
      content: contentLines.join('\n')
    };
  }, []);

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
        onUpdateMessage(msgId, { content: `[Socket] Reconnecting${dots}` });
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
      const { statusLines, content } = splitStatusFromStream(data);

      for (const statusLine of statusLines) {
        addSystemMessage(statusLine);

        if (
          statusLine.includes('Gemini ACP process ready') ||
          statusLine.includes('Gemini ACP session created') ||
          statusLine.includes('Gemini ACP initialize completed') ||
          statusLine.includes('Gemini ACP signaled ready')
        ) {
          setAcpState('ready');
        }

        if (statusLine.includes('Gemini CLI exited')) {
          setAcpState('offline');
        }
      }

      if (!content) {
        return;
      }

      if (!currentAiMsgIdRef.current) {
        // Create new AI message bubble if one doesn't exist
        const newId = Date.now().toString();
        currentAiMsgIdRef.current = newId;
        onAddMessage({
          id: newId,
          role: 'assistant',
          content,
          timestamp: Date.now(),
          meta: { ...pendingAssistantMetaRef.current }
        });
        pendingAssistantMetaRef.current = {};
      } else {
        // Append to existing bubble
        onAppendMessage(currentAiMsgIdRef.current, content);
      }
    });

    socketRef.current.on('chat_meta', (meta: ChatMetaPayload) => {
      const metaPatch: NonNullable<Message['meta']> = {};
      if (typeof meta?.model === 'string' && meta.model.trim()) {
        metaPatch.model = meta.model.trim();
      }
      if (typeof meta?.inputTokens === 'number' && Number.isFinite(meta.inputTokens) && meta.inputTokens >= 0) {
        metaPatch.inputTokens = Math.round(meta.inputTokens);
      }
      if (typeof meta?.outputTokens === 'number' && Number.isFinite(meta.outputTokens) && meta.outputTokens >= 0) {
        metaPatch.outputTokens = Math.round(meta.outputTokens);
      }

      if (Object.keys(metaPatch).length === 0) {
        return;
      }

      const currentMessageId = currentAiMsgIdRef.current;
      if (currentMessageId) {
        onUpdateMessageMeta(currentMessageId, metaPatch);
        return;
      }

      pendingAssistantMetaRef.current = {
        ...pendingAssistantMetaRef.current,
        ...metaPatch
      };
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
      setAcpState('offline');
      onConnectionStateChange?.('reconnecting');
      ensureReconnectMessage();
      if (!wasDisconnectedRef.current) {
        addSystemMessage(`[Socket Error] Failed to connect to backend: ${err.message}`);
        wasDisconnectedRef.current = true;
      }
      currentAiMsgIdRef.current = null;
    });

    socketRef.current.on('connect', () => {
      setAcpState('connecting');
      onConnectionStateChange?.('connected');
      reconnectInFlightRef.current = false;
      stopReconnectTicker();

      if (reconnectMessageIdRef.current) {
        onUpdateMessage(reconnectMessageIdRef.current, { content: '[Socket] Reconnected to backend.' });
        reconnectMessageIdRef.current = null;
      } else if (wasDisconnectedRef.current) {
        addSystemMessage('[Socket] Reconnected to backend.');
      }
      wasDisconnectedRef.current = false;
      fetchSkills();
    });

    socketRef.current.on('disconnect', (reason) => {
      setAcpState('offline');
      onConnectionStateChange?.('reconnecting');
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
      pendingAssistantMetaRef.current = {};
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

      onConnectionStateChange?.('reconnecting');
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
      onConnectionStateChange?.('offline');
    };
  }, [fetchSkills, splitStatusFromStream]);

  useEffect(() => {
    fetchSkills();
    const skillsInterval = setInterval(fetchSkills, 30000);
    return () => {
      clearInterval(skillsInterval);
    };
  }, [fetchSkills]);

  const acpBadgeClass = acpState === 'ready' ? 'state-connected' : acpState === 'connecting' ? 'state-reconnecting' : 'state-offline';
  const acpBadgeLabel = acpState === 'ready' ? 'ACP Connected' : acpState === 'connecting' ? 'ACP Connecting' : 'ACP Disconnected';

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
    pendingAssistantMetaRef.current = {};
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

  const handleSkillChange = (value: string) => {
    setSelectedSkill(value);
    if (!value) {
      return;
    }

    setInput(prev => {
      const trimmed = prev.trimEnd();
      return trimmed.length > 0 ? `${trimmed} /${value}` : `/${value} `;
    });

    setSelectedSkill('');
    textareaRef.current?.focus();
  };

  return (
    <div className="main-content">
      <div className="header">
        <h2>Command Center</h2>
        <span className={`chat-connection-badge ${acpBadgeClass}`}>{acpBadgeLabel}</span>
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
            {msg.role === 'assistant' && (msg.meta?.model || typeof msg.meta?.inputTokens === 'number' || typeof msg.meta?.outputTokens === 'number') && (
              <div className="message-meta-row">
                {msg.meta?.model && (
                  <span className="message-meta-chip">MODEL: {msg.meta.model}</span>
                )}
                {typeof msg.meta?.inputTokens === 'number' && (
                  <span className="message-meta-chip">IN: {formatTokens(msg.meta.inputTokens)}</span>
                )}
                {typeof msg.meta?.outputTokens === 'number' && (
                  <span className="message-meta-chip">OUT: {formatTokens(msg.meta.outputTokens)}</span>
                )}
              </div>
            )}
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
            ref={textareaRef}
            className="chat-input"
            placeholder="Type a command or query... (Shift+Enter for new line)"
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={activeToolCall !== null}
          />
          <select
            className="chat-skill-select"
            value={selectedSkill}
            onChange={(e) => handleSkillChange(e.target.value)}
            disabled={activeToolCall !== null || skills.length === 0}
            title={skills.length === 0 ? 'No skills available yet' : 'Insert a slash skill command'}
          >
            <option value="">Skills</option>
            {skills.map(skill => (
              <option key={skill} value={skill}>{skill}</option>
            ))}
          </select>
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
