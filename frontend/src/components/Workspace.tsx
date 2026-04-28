import { useState, useEffect } from 'react';
import ReactMarkdown from 'react-markdown';
import { Calendar, Mail, RefreshCw } from 'lucide-react';
import type { UsageStats } from '../types';
import { UsageMonitor } from './UsageMonitor';

export function Workspace() {
  const [usageStats, setUsageStats] = useState<UsageStats>({});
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
        if (res.ok) setUsageStats(await res.json());
      } catch (e) {
        // backend not yet up — ignore
      }
    };

    fetchUsage();
    refreshAgendaSummary();
    refreshEmailSummary();

    const usageInterval = setInterval(fetchUsage, 3000);
    return () => {
      clearInterval(usageInterval);
    };
  }, []);

  return (
    <div className="workspace-panel">
      <div className="header">
        <h2>Workspace Integrations</h2>
      </div>
      <div className="scrollable">

        <UsageMonitor stats={usageStats} />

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
                <ReactMarkdown>{agendaSummary || 'Refreshing agenda summary...'}</ReactMarkdown>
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
                >{emailSummary || 'Refreshing email summary...'}</ReactMarkdown>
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
