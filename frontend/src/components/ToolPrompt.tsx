import { AlertTriangle, Check, X } from 'lucide-react';
import type { ToolCall } from '../types';

interface ToolPromptProps {
  toolCall: ToolCall;
  onConfirm: (id: string) => void;
  onDeny: (id: string) => void;
}

export function ToolPrompt({ toolCall, onConfirm, onDeny }: ToolPromptProps) {
  if (toolCall.status !== 'pending') return null;

  return (
    <div className="tool-prompt">
      <h4>
        <AlertTriangle size={18} />
        Action Required: {toolCall.name}
      </h4>
      <p style={{ marginBottom: '8px', fontSize: '14px' }}>
        The AI is requesting to execute a tool. Please review the parameters:
      </p>
      <div className="tool-code">
        {JSON.stringify(toolCall.parameters, null, 2)}
      </div>
      <div className="tool-actions">
        <button className="success" onClick={() => onConfirm(toolCall.id)}>
          <Check size={16} style={{ marginRight: '4px', verticalAlign: 'middle' }}/> Confirm
        </button>
        <button className="danger" onClick={() => onDeny(toolCall.id)}>
          <X size={16} style={{ marginRight: '4px', verticalAlign: 'middle' }}/> Deny
        </button>
      </div>
    </div>
  );
}
