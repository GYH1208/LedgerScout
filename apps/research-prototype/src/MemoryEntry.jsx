import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Notebook } from '@phosphor-icons/react';

export function MemoryEntry({ getContext }) {
  const [panel, setPanel] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  async function open() {
    if (loading || panel) return;
    const context = getContext();
    setError('');
    setLoading(true);
    try {
      const { default: Component } = await import('./MemoryPanel.jsx');
      setPanel({ Component, context });
    } catch {
      setError('记忆面板未能加载，请重试。');
    } finally {
      setLoading(false);
    }
  }
  return <>
    <button className="memory-entry" aria-haspopup="dialog" onClick={open} aria-busy={loading}>
      <Notebook size={18} aria-hidden="true" />研究记忆
    </button>
    {error && <span role="alert">{error}</span>}
    {panel && createPortal(<panel.Component context={panel.context} close={() => setPanel(null)} />, document.body)}
  </>;
}
