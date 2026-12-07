import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import TopAppBar from './TopAppBar';

const API_URL = import.meta.env.VITE_API_URL || 'https://api.aapnaestore.com';

// Inline links: [label](/relative/path). Same rule as the server (src/utils/guides.js).
const safeHref = (h) => (/^\/[A-Za-z0-9\-_/#?=&.]*$/.test(h) || h.startsWith('https://aapnaestore.com/')) ? h : null;
const renderInline = (text) => {
  const out = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0, m, i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const href = safeHref(m[2]);
    if (!href) out.push(m[1]);
    else if (href.startsWith('/')) out.push(<Link key={i++} to={href} className="text-[#006d2f] underline">{m[1]}</Link>);
    else out.push(<a key={i++} href={href} className="text-[#006d2f] underline">{m[1]}</a>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
};

const GuidePage = () => {
  const { slug } = useParams();
  const [guide, setGuide] = useState(null);
  const [state, setState] = useState('loading'); // loading | ok | missing

  useEffect(() => {
    let alive = true;
    setState('loading');
    fetch(`${API_URL}/api/public/guides/${encodeURIComponent(slug)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('missing'))))
      .then((j) => { if (alive && j.success) { setGuide(j.data); setState('ok'); } else if (alive) setState('missing'); })
      .catch(() => { if (alive) setState('missing'); });
    return () => { alive = false; };
  }, [slug]);

  // Title + description for browsers (crawlers get the same text from the server).
  useEffect(() => {
    if (!guide) return;
    const prevTitle = document.title;
    document.title = guide.title;
    let meta = document.querySelector('meta[name="description"]');
    const prevDesc = meta ? meta.getAttribute('content') : null;
    if (meta) meta.setAttribute('content', guide.description);
    return () => { document.title = prevTitle; if (meta && prevDesc !== null) meta.setAttribute('content', prevDesc); };
  }, [guide]);

  return (
    <div className="min-h-screen bg-white">
      <TopAppBar title="Guides" />
      <main className="max-w-2xl mx-auto px-4 py-8 text-[#191c1e]">
        {state === 'loading' && <p className="text-sm text-[#556067]">Loading…</p>}
        {state === 'missing' && (
          <div>
            <h1 className="text-2xl font-bold mb-2">Guide not found</h1>
            <Link to="/" className="text-[#006d2f] underline">Go to AapnaEstore</Link>
          </div>
        )}
        {state === 'ok' && guide && (
          <article>
            <h1 className="text-3xl font-bold leading-tight mb-2">{guide.h1}</h1>
            <p className="text-xs text-[#556067] mb-6">Updated {guide.updated}</p>
            {guide.blocks.map((b, idx) => {
              if (b.type === 'h2') return <h2 key={idx} className="text-xl font-bold mt-8 mb-2">{b.text}</h2>;
              if (b.type === 'h3') return <h3 key={idx} className="text-base font-semibold mt-5 mb-1">{b.text}</h3>;
              if (b.type === 'p') return <p key={idx} className="text-[15px] leading-7 mb-3">{renderInline(b.text)}</p>;
              if (b.type === 'ul') return (
                <ul key={idx} className="list-disc pl-5 mb-3 space-y-1 text-[15px] leading-7">
                  {(b.items || []).map((it, j) => <li key={j}>{renderInline(it)}</li>)}
                </ul>
              );
              if (b.type === 'cta') {
                const href = safeHref(b.href || '/');
                return href ? (
                  <div key={idx} className="mt-8">
                    <Link to={href} className="inline-block bg-[#006d2f] text-white font-semibold px-6 py-3 rounded-xl">{b.text}</Link>
                  </div>
                ) : null;
              }
              return null;
            })}
          </article>
        )}
      </main>
    </div>
  );
};

export default GuidePage;
