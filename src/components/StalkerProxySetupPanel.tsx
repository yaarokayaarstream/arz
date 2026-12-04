import React, { useState } from 'react';
import { Check, Copy, Settings, Zap } from 'lucide-react';
import { Language } from '../types';
import {
  getApiBaseUrl,
  getCustomBackendUrl,
  setCustomBackendUrl,
  checkBackendHealth,
  isStaticHosting,
} from '../services/apiConfig';
import { CLOUDFLARE_STALKER_WORKER_CODE } from '../services/macPortalService';

interface StalkerProxySetupPanelProps {
  lang: Language;
  defaultOpen?: boolean;
  onConfigSaved?: () => void;
}

export const StalkerProxySetupPanel: React.FC<StalkerProxySetupPanelProps> = ({
  lang,
  defaultOpen = false,
  onConfigSaved,
}) => {
  const isHindi = lang === 'hi';
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [workerInput, setWorkerInput] = useState(getCustomBackendUrl());
  const [status, setStatus] = useState<{ online: boolean; url: string; latencyMs: number } | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [copiedWorker, setCopiedWorker] = useState(false);

  React.useEffect(() => {
    if (defaultOpen) {
      setIsOpen(true);
    }
  }, [defaultOpen]);

  const handleCheck = async () => {
    setIsChecking(true);
    const res = await checkBackendHealth();
    setStatus(res);
    setIsChecking(false);
  };

  const handleSave = () => {
    setCustomBackendUrl(workerInput);
    handleCheck();
    onConfigSaved?.();
  };

  const handleReset = () => {
    setCustomBackendUrl('');
    setWorkerInput('');
    handleCheck();
    onConfigSaved?.();
  };

  const handleCopyWorkerCode = () => {
    navigator.clipboard.writeText(CLOUDFLARE_STALKER_WORKER_CODE);
    setCopiedWorker(true);
    setTimeout(() => setCopiedWorker(false), 2500);
  };

  const activeEndpoint = getApiBaseUrl();

  return (
    <div className="pt-2 border-t border-slate-100">
      <button
        type="button"
        onClick={() => {
          const next = !isOpen;
          setIsOpen(next);
          if (next && !status) handleCheck();
        }}
        className="w-full flex items-center justify-between text-left text-xs font-semibold text-slate-600 hover:text-indigo-600 py-1.5 px-1 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-1.5">
          <Zap className="w-3.5 h-3.5 text-amber-500 shrink-0" />
          <span>
            {isHindi
              ? 'GitHub Pages Stalker प्रॉक्सी सेटअप (100% असली प्लेलिस्ट)'
              : 'GitHub Pages Stalker Proxy Setup (Cloudflare Worker / Backend)'}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="inline-flex items-center gap-1 text-[11px] text-indigo-600 font-mono font-medium">
            {getCustomBackendUrl() ? 'Custom Proxy' : isStaticHosting() ? 'GitHub Pages' : 'Local Node'}
          </span>
          <Settings
            className={`w-3.5 h-3.5 text-slate-400 transition-transform ${
              isOpen ? 'rotate-90 text-indigo-600' : ''
            }`}
          />
        </div>
      </button>

      {isOpen && (
        <div className="mt-2.5 p-3.5 bg-slate-50 border border-slate-200/90 rounded-xl space-y-3 text-xs animate-in fade-in duration-150">
          <div>
            <p className="font-bold text-slate-800">
              {isHindi
                ? 'Stalker / MAG पोर्टल प्रॉक्सी यूआरएल (GitHub Pages के लिए)'
                : 'Stalker / MAG Portal Proxy URL (Required on GitHub Pages for strict portals)'}
            </p>
            <p className="text-[11px] text-slate-600 leading-relaxed mt-1">
              {isHindi
                ? 'असली Stalker पोर्टल को "Cookie: mac=..." और "MAG250 User-Agent" हेडर चाहिए होते हैं, जिन्हें ब्राउज़र GitHub Pages पर ब्लॉक कर देता है। नीचे दिया गया फ्री Cloudflare Worker कोड 30 सेकंड में डिप्लॉय करके उसका URL यहाँ सेव करें — फिर हर असली पोर्टल 100% काम करेगा।'
                : 'Real Stalker/MAG portals require server-side "Cookie: mac=..." and "MAG250 User-Agent" headers that browsers block on static GitHub Pages. Deploy our free 1-click Cloudflare Worker (takes 30s) and paste its URL below for 100% real MAC playlists.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={workerInput}
              onChange={(e) => setWorkerInput(e.target.value)}
              placeholder="https://your-stalker-proxy.workers.dev"
              className="flex-1 min-w-[180px] py-1.5 px-2.5 bg-white border border-slate-200 rounded-lg text-slate-800 font-mono text-[11px] focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
            <button
              type="button"
              onClick={handleSave}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg text-xs cursor-pointer shadow-2xs"
            >
              {isHindi ? 'सेव करें' : 'Save'}
            </button>
            {workerInput && (
              <button
                type="button"
                onClick={handleReset}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 rounded-lg text-xs cursor-pointer"
              >
                {isHindi ? 'रीसेट' : 'Reset'}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-200/70">
            <button
              type="button"
              onClick={handleCopyWorkerCode}
              className="px-2.5 py-1.5 bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg text-[11px] font-bold flex items-center gap-1.5 cursor-pointer shadow-2xs transition-colors"
            >
              {copiedWorker ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="text-emerald-700">
                    {isHindi ? 'Worker कोड कॉपी हो गया!' : 'Cloudflare Worker Code Copied!'}
                  </span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-indigo-600" />
                  <span>
                    {isHindi ? 'फ्री Cloudflare Worker कोड कॉपी करें' : 'Copy Free Cloudflare Worker Code'}
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleCheck}
              disabled={isChecking}
              className="text-indigo-600 hover:text-indigo-800 font-semibold text-[11px] cursor-pointer"
            >
              {isChecking
                ? isHindi
                  ? 'जाँच हो रही है...'
                  : 'Testing...'
                : status
                  ? status.online
                    ? `✓ Online (${status.latencyMs}ms)`
                    : '✗ Offline'
                  : isHindi
                    ? 'प्रॉक्सी टेस्ट करें'
                    : 'Test Proxy'}
            </button>
          </div>

          <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
            <span>{isHindi ? 'सक्रिय प्रॉक्सी:' : 'Active Proxy:'}</span>
            <code className="text-slate-700 font-bold truncate max-w-[260px]">
              {activeEndpoint || 'Same-Origin (/api)'}
            </code>
          </div>
        </div>
      )}
    </div>
  );
};
