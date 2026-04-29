import { useState, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import { Calendar, Mail, RefreshCw } from 'lucide-react';
import type { UsageStats } from '../types';
import { UsageMonitor } from './UsageMonitor';

interface WorkspaceProps {
  connectionState: 'connected' | 'reconnecting' | 'offline';
}

interface UsagePoint {
  timestamp: number;
  totalTokens: number;
}

function getTotalTokens(stats: UsageStats): number {
  return Object.values(stats).reduce((sum, model) => {
    return sum + model.inputTokens + model.outputTokens + model.cacheReads;
  }, 0);
}

export function Workspace({ connectionState }: WorkspaceProps) {
  const [usageStats, setUsageStats] = useState<UsageStats>({});
  const [backendHealth, setBackendHealth] = useState<'up' | 'down'>('down');
  const [usageHistory, setUsageHistory] = useState<UsagePoint[]>([]);
  const [lastUsageAt, setLastUsageAt] = useState<number | null>(null);
  const [agendaSummary, setAgendaSummary] = useState('');
  const [agendaSummaryModel, setAgendaSummaryModel] = useState('');
  const [agendaRefreshedAt, setAgendaRefreshedAt] = useState('');
  const [isRefreshingAgenda, setIsRefreshingAgenda] = useState(false);
  const [agendaRefreshError, setAgendaRefreshError] = useState('');
  const [emailSummary, setEmailSummary] = useState('');
  const [emailSummaryModel, setEmailSummaryModel] = useState('');
  const [emailRefreshedAt, setEmailRefreshedAt] = useState('');
  const [isRefreshingEmails, setIsRefreshingEmails] = useState(false);
  const [emailRefreshError, setEmailRefreshError] = useState('');
  const [mcpServers, setMcpServers] = useState<string[]>([]);

  const fetchMcpServers = async () => {
    try {
      const res = await fetch('http://localhost:31337/api/workspace/mcp');
      if (!res.ok) {
        return;
      }

      const data = await res.json();
      if (Array.isArray(data?.items)) {
        setMcpServers(data.items.filter((item: unknown) => typeof item === 'string' && item.trim().length > 0));
      }
    } catch {
      // Backend may be unavailable while starting.
    }
  };

  const refreshAgendaSummary = async () => {
    setIsRefreshingAgenda(true);
    setAgendaRefreshError('');

    try {
      const res = await fetch('http://localhost:31337/api/workspace/agenda/refresh', {
        method: 'POST'
      });

      if (!res.ok) {
        let detail = `Request failed (${res.status})`;
        try {
          const data = await res.json();
          detail = data?.detail || data?.error || detail;
        } catch {
          // ignore json parse issues and keep status-based detail
        }
        throw new Error(detail);
      }

      const data = await res.json();
      setAgendaSummary(data?.summary || 'No summary text returned.');
      setAgendaSummaryModel(data?.model || '');
      setAgendaRefreshedAt(data?.refreshedAt || '');
    } catch (e) {
      setAgendaRefreshError(e instanceof Error ? e.message : 'Failed to refresh agenda summary');
    } finally {
      setIsRefreshingAgenda(false);
    }
  };

  const refreshEmailSummary = async () => {
    setIsRefreshingEmails(true);
    setEmailRefreshError('');

    try {
      const res = await fetch('http://localhost:31337/api/workspace/emails/refresh', {
        method: 'POST'
      });

      if (!res.ok) {
        let detail = `Request failed (${res.status})`;
        try {
          const data = await res.json();
          detail = data?.detail || data?.error || detail;
        } catch {
          // ignore json parse issues and keep status-based detail
        }
        throw new Error(detail);
      }

      const data = await res.json();
      setEmailSummary(data?.summary || 'No summary text returned.');
      setEmailSummaryModel(data?.model || '');
      setEmailRefreshedAt(data?.refreshedAt || '');
    } catch (e) {
      setEmailRefreshError(e instanceof Error ? e.message : 'Failed to refresh email summary');
    } finally {
      setIsRefreshingEmails(false);
    }
  };

  useEffect(() => {
    const fetchUsage = async () => {
      try {
        const res = await fetch('http://localhost:31337/api/usage');
        if (res.ok) {
          setBackendHealth('up');
          const data = await res.json();
          setUsageStats(data);
          setLastUsageAt(Date.now());
          setUsageHistory(prev => {
            const totalTokens = getTotalTokens(data);
            const nextPoint = { timestamp: Date.now(), totalTokens };

            if (prev.length === 0) {
              return [nextPoint];
            }

            const lastPoint = prev[prev.length - 1];
            if (lastPoint.totalTokens === nextPoint.totalTokens) {
              return prev;
            }

            return [...prev.slice(-44), nextPoint];
          });
        } else {
          setBackendHealth('down');
        }
      } catch (e) {
        setBackendHealth('down');
        // backend not yet up — ignore
      }
    };

    fetchUsage();

    const usageInterval = setInterval(fetchUsage, 3000);
    return () => {
      clearInterval(usageInterval);
    };
  }, []);

  useEffect(() => {
    fetchMcpServers();
    const mcpInterval = setInterval(fetchMcpServers, 15000);
    return () => {
      clearInterval(mcpInterval);
    };
  }, []);

  useEffect(() => {
    if (connectionState === 'connected') {
      fetchMcpServers();
    }
  }, [connectionState]);

  const socketStatusLabel = connectionState === 'connected'
    ? 'Connected'
    : connectionState === 'reconnecting'
      ? 'Connecting'
      : 'Disconnected';

  const socketStatusClass = connectionState === 'reconnecting' ? 'state-reconnecting' : `state-${connectionState}`;
  const backendStatusClass = backendHealth === 'up' ? 'state-connected' : 'state-offline';

  return (
    <div className="workspace-panel">
      <div className="header">
        <h2>Workspace Integrations</h2>
      </div>
      <div className="scrollable">

        <div className="widget">
          <div className="widget-header widget-header-between">
            <div className="widget-header-title">Status</div>
            <div className="status-pill-group">
              <span className={`status-pill ${socketStatusClass}`}>Socket: {socketStatusLabel}</span>
              <span className={`status-pill ${backendStatusClass}`}>Backend: {backendHealth === 'up' ? 'Up' : 'Down'}</span>
            </div>
          </div>
          <div className="widget-body status-grid">
            <div className="status-metric">
              <p>Last Usage Sync</p>
              <strong>{lastUsageAt ? new Date(lastUsageAt).toLocaleTimeString() : 'No data yet'}</strong>
            </div>
            <div className="status-metric">
              <p>Agenda</p>
              <strong>{agendaRefreshedAt ? new Date(agendaRefreshedAt).toLocaleTimeString() : 'Not refreshed'}</strong>
            </div>
            <div className="status-metric">
              <p>Email</p>
              <strong>{emailRefreshedAt ? new Date(emailRefreshedAt).toLocaleTimeString() : 'Not refreshed'}</strong>
            </div>
          </div>
          <div className="mcp-status">
            <p>MCP Servers</p>
            <div className="integrations-strip">
              {mcpServers.length > 0 ? (
                mcpServers.map(server => (
                  <span key={server} className="integration-chip">{server}</span>
                ))
              ) : (
                <span className="integration-chip">No MCP servers listed</span>
              )}
            </div>
          </div>
          <div className="integrations-strip">
            <span className="integration-chip live">Gmail</span>
            <span className="integration-chip live">Google Calendar</span>
            <span className="integration-chip">GitHub</span>
            <span className="integration-chip">Google Drive</span>
          </div>
        </div>

        <UsageMonitor stats={usageStats} history={usageHistory} />

        {/* Agenda Widget */}
        <div className="widget">
          <div className="widget-header widget-header-between">
            <div className="widget-header-title">
              <Calendar size={16} />
              Today's Agenda
            </div>
            <button
              type="button"
              className="workspace-refresh-btn"
              onClick={refreshAgendaSummary}
              disabled={isRefreshingAgenda}
            >
              <RefreshCw size={14} className={isRefreshingAgenda ? 'spin' : ''} />
              {isRefreshingAgenda ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
          <div className="widget-body">
            {agendaRefreshError ? (
              <p className="widget-item-sub workspace-error">{agendaRefreshError}</p>
            ) : (
              <div className="workspace-summary-markdown">
                <ReactMarkdown>{agendaSummary || 'Nothing here yet. Click refresh.'}</ReactMarkdown>
              </div>
            )}
            {(agendaSummaryModel || agendaRefreshedAt) && (
              <p className="widget-item-sub workspace-summary-meta">
                {agendaSummaryModel && `Model: ${agendaSummaryModel}`}
                {agendaSummaryModel && agendaRefreshedAt && ' • '}
                {agendaRefreshedAt && `Updated: ${new Date(agendaRefreshedAt).toLocaleTimeString()}`}
              </p>
            )}
          </div>
        </div>

        {/* Emails Widget */}
        <div className="widget">
          <div className="widget-header widget-header-between">
            <div className="widget-header-title">
              <Mail size={16} />
              Recent Emails
            </div>
            <button
              type="button"
              className="workspace-refresh-btn"
              onClick={refreshEmailSummary}
              disabled={isRefreshingEmails}
            >
              <RefreshCw size={14} className={isRefreshingEmails ? 'spin' : ''} />
              {isRefreshingEmails ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
          <div className="widget-body">
            {emailRefreshError ? (
              <p className="widget-item-sub workspace-error">{emailRefreshError}</p>
            ) : (
              <div className="workspace-summary-markdown">
                <ReactMarkdown
                  components={{
                    a: ({ href, children }) => (
                      <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
                    )
                  }}
                >{emailSummary || 'Nothing here yet. Click refresh.'}</ReactMarkdown>
              </div>
            )}
            {(emailSummaryModel || emailRefreshedAt) && (
              <p className="widget-item-sub workspace-summary-meta">
                {emailSummaryModel && `Model: ${emailSummaryModel}`}
                {emailSummaryModel && emailRefreshedAt && ' • '}
                {emailRefreshedAt && `Updated: ${new Date(emailRefreshedAt).toLocaleTimeString()}`}
              </p>
            )}
          </div>
        </div>

      </div>
    </div>
  );
}
