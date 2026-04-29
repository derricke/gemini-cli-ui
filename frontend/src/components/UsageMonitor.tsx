import { Activity } from 'lucide-react';
import type { UsageStats } from '../types';
import { Fragment } from 'react';

interface UsageMonitorProps {
  stats: UsageStats;
  history: Array<{ timestamp: number; totalTokens: number }>;
}

function fmt(n: number): string {
  return n.toLocaleString();
}

function buildPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
}

export function UsageMonitor({ stats, history }: UsageMonitorProps) {
  const models = Object.values(stats);
  const totalRequests = models.reduce((sum, m) => sum + m.requests, 0);
  const totalTokens = models.reduce((sum, m) => sum + m.inputTokens + m.outputTokens + m.cacheReads, 0);

  const chartWidth = 600;
  const chartHeight = 170;
  const chartPadding = 16;
  const hasHistory = history.length > 1;

  const minY = hasHistory ? Math.min(...history.map(p => p.totalTokens)) : 0;
  const maxY = hasHistory ? Math.max(...history.map(p => p.totalTokens)) : 1;
  const ySpan = Math.max(1, maxY - minY);

  const points = history.map((p, i) => {
    const x = chartPadding + (i * (chartWidth - chartPadding * 2)) / Math.max(1, history.length - 1);
    const y = chartHeight - chartPadding - ((p.totalTokens - minY) / ySpan) * (chartHeight - chartPadding * 2);
    return { x, y };
  });

  const linePath = buildPath(points);
  const areaPath = points.length
    ? `${linePath} L ${points[points.length - 1].x} ${chartHeight - chartPadding} L ${points[0].x} ${chartHeight - chartPadding} Z`
    : '';

  return (
    <div className="widget">
      <div className="widget-header widget-header-between">
        <div className="widget-header-title">
          <Activity size={16} />
          Session Token Usage
        </div>
        <span className="widget-item-sub">{fmt(totalTokens)} total tokens</span>
      </div>
      <div className="widget-body usage-hero">
        <div className="usage-statline">
          <div>
            <p className="usage-stat-label">Requests</p>
            <p className="usage-stat-value">{fmt(totalRequests)}</p>
          </div>
          <div>
            <p className="usage-stat-label">Models Active</p>
            <p className="usage-stat-value">{fmt(models.length)}</p>
          </div>
          <div>
            <p className="usage-stat-label">Window</p>
            <p className="usage-stat-value">This session</p>
          </div>
        </div>

        <div className="usage-chart-wrap">
          {hasHistory ? (
            <svg className="usage-chart" viewBox={`0 0 ${chartWidth} ${chartHeight}`} preserveAspectRatio="none" aria-label="Token usage chart">
              <defs>
                <linearGradient id="usageFill" x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="rgba(83, 181, 135, 0.35)" />
                  <stop offset="100%" stopColor="rgba(83, 181, 135, 0.03)" />
                </linearGradient>
              </defs>
              <path d={areaPath} fill="url(#usageFill)" />
              <path d={linePath} className="usage-line" fill="none" />
              <circle cx={points[points.length - 1].x} cy={points[points.length - 1].y} r="4" className="usage-dot" />
            </svg>
          ) : (
            <p className="usage-empty">Usage graph will appear once token totals change.</p>
          )}
        </div>
      </div>

      <div className="usage-table-wrapper">
        {models.length === 0 ? (
          <p className="usage-empty">No requests yet.</p>
        ) : (
          <table className="usage-table">
            <thead>
              <tr>
                <th className="usage-col-model">Model</th>
                <th className="usage-col-num">Reqs</th>
                <th className="usage-col-num">Input</th>
                <th className="usage-col-num">Cache</th>
                <th className="usage-col-num">Output</th>
              </tr>
            </thead>
            <tbody>
              {models.map(m => (
                <Fragment key={m.model}>
                  <tr key={m.model} className="usage-model-row">
                    <td className="usage-col-model usage-model-name" title={m.model}>{m.model}</td>
                    <td className="usage-col-num">{fmt(m.requests)}</td>
                    <td className="usage-col-num">{fmt(m.inputTokens)}</td>
                    <td className="usage-col-num">{fmt(m.cacheReads)}</td>
                    <td className="usage-col-num">{fmt(m.outputTokens)}</td>
                  </tr>
                  {Object.entries(m.agents).map(([agentName, a]) => (
                    <tr key={`${m.model}-${agentName}`} className="usage-agent-row">
                      <td className="usage-col-model usage-agent-name" title={agentName}>↳ {agentName}</td>
                      <td className="usage-col-num">{fmt(a.requests)}</td>
                      <td className="usage-col-num">{fmt(a.inputTokens)}</td>
                      <td className="usage-col-num">{fmt(a.cacheReads)}</td>
                      <td className="usage-col-num">{fmt(a.outputTokens)}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}



