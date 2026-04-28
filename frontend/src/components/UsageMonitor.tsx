import { Activity } from 'lucide-react';
import type { UsageStats } from '../types';

interface UsageMonitorProps {
  stats: UsageStats;
}

function fmt(n: number): string {
  return n.toLocaleString();
}

export function UsageMonitor({ stats }: UsageMonitorProps) {
  const models = Object.values(stats);

  return (
    <div className="widget">
      <div className="widget-header">
        <Activity size={16} />
        Model Usage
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
                <>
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
                </>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}



