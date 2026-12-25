import React, { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { FileText, Printer, Receipt, X } from 'lucide-react';

/**
 * Paper choice for every Print button.
 *   A4          - normal office laser / inkjet paper
 *   DOT_MATRIX  - continuous dot matrix paper, 9.5" x 11" (with the tractor-feed strips)
 *   THERMAL_80  - 80mm receipt roll (only offered where a receipt layout exists)
 */
export type PaperFormat = 'A4' | 'DOT_MATRIX' | 'THERMAL_80';

const LAST_FORMAT_KEY = 'print_paper_format';

const readLastFormat = (): PaperFormat | null => {
  try {
    const v = localStorage.getItem(LAST_FORMAT_KEY);
    return v === 'A4' || v === 'DOT_MATRIX' || v === 'THERMAL_80' ? v : null;
  } catch {
    return null;
  }
};

const OPTIONS: { format: PaperFormat; title: string; detail: string; Icon: typeof FileText }[] = [
  { format: 'A4', title: 'A4', detail: 'Normal office printer paper', Icon: FileText },
  { format: 'DOT_MATRIX', title: 'Dot matrix', detail: 'Continuous paper, 9.5" × 11"', Icon: Printer },
  { format: 'THERMAL_80', title: '80mm receipt', detail: 'Small receipt printer roll', Icon: Receipt }
];

const PaperFormatDialog: React.FC<{
  allowThermal: boolean;
  onDone: (format: PaperFormat | null) => void;
}> = ({ allowThermal, onDone }) => {
  const options = OPTIONS.filter(o => allowThermal || o.format !== 'THERMAL_80');
  const last = readLastFormat();
  const preferred = options.find(o => o.format === last)?.format ?? 'A4';
  const preferredRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    preferredRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDone(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDone]);

  return (
    <div
      className="fixed inset-0 z-[300] bg-slate-900/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="paper-format-title"
      onClick={e => {
        if (e.target === e.currentTarget) onDone(null);
      }}
    >
      <div className="bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl w-full max-w-sm overflow-hidden">
        <div className="px-5 pt-5 pb-3 flex items-center justify-between gap-3">
          <div>
            <h2 id="paper-format-title" className="text-base font-bold text-slate-900">Print on which paper?</h2>
            <p className="text-xs text-slate-500 mt-0.5">The page is laid out to fit the paper you choose.</p>
          </div>
          <button
            type="button"
            onClick={() => onDone(null)}
            className="w-9 h-9 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center shrink-0 cursor-pointer"
            aria-label="Cancel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 pb-5 space-y-2">
          {options.map(({ format, title, detail, Icon }) => {
            const isPreferred = format === preferred;
            return (
              <button
                key={format}
                ref={isPreferred ? preferredRef : undefined}
                type="button"
                onClick={() => onDone(format)}
                className={`w-full p-3.5 rounded-xl border-2 flex items-center gap-3 text-left transition cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 ${isPreferred ? 'border-blue-500 bg-blue-50/60' : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'}`}
              >
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${isPreferred ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700'}`}>
                  <Icon className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-900">{title}</span>
                    {format === last && (
                      <span className="text-[11px] font-bold text-blue-700 bg-blue-100 px-1.5 py-0.5 rounded-md">Last used</span>
                    )}
                  </div>
                  <span className="text-xs text-slate-500">{detail}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};

/** Ask which paper to print on. Resolves to null when the user cancels. */
export function choosePrintFormat(opts: { allowThermal?: boolean } = {}): Promise<PaperFormat | null> {
  return new Promise(resolve => {
    const host = document.createElement('div');
    host.setAttribute('data-print-format-dialog', '');
    document.body.appendChild(host);
    const root = createRoot(host);
    let finished = false;
    const onDone = (format: PaperFormat | null) => {
      if (finished) return;
      finished = true;
      if (format) {
        try {
          localStorage.setItem(LAST_FORMAT_KEY, format);
        } catch { }
      }
      root.unmount();
      host.remove();
      resolve(format);
    };
    root.render(<PaperFormatDialog allowThermal={!!opts.allowThermal} onDone={onDone} />);
  });
}

/*
 * Dot matrix layout rules, shared by both kinds of printing:
 * plain black text in a fixed-width font (prints sharp and fast on a dot matrix head),
 * no shading, coloured backgrounds, shadows, rounded corners, logos or icons,
 * and solid black lines.
 */
const DOT_MATRIX_PAGE = '@page { size: 9.5in 11in; margin: 0.3in 0.55in; }';
const DOT_MATRIX_RULES = `
  html, body { background: #fff !important; }
  body, body * {
    font-family: 'Courier New', Courier, monospace !important;
    color: #000 !important;
    background: transparent !important;
    background-image: none !important;
    box-shadow: none !important;
    text-shadow: none !important;
    border-radius: 0 !important;
    filter: none !important;
    -webkit-print-color-adjust: economy !important;
    print-color-adjust: economy !important;
  }
  img, svg.lucide { display: none !important; }
  table { border-collapse: collapse !important; }
  /* Light grey lines are too faint for a dot matrix ribbon: every line prints solid black */
  body *, hr { border-color: #000 !important; }
  tr { page-break-inside: avoid; break-inside: avoid; }
`;

/** 80mm receipt layouts spread across the page on A4 and dot matrix paper. */
const WIDE_RECEIPT_RULES = `
  .receipt-80mm {
    width: auto !important;
    max-width: none !important;
    font-size: 13px !important;
    margin: 0 !important;
  }
`;

/** Styles for printing the current screen (bills, reports, payslips). */
function screenPrintCss(format: PaperFormat): string {
  if (format === 'THERMAL_80') return ''; // the app's built-in print styles are already 80mm
  if (format === 'A4') {
    return `@media print { @page { size: A4 portrait; margin: 10mm; } ${WIDE_RECEIPT_RULES} }`;
  }
  // A slightly larger base size: dot matrix text needs to be bigger than laser text to read well
  return `@media print { ${DOT_MATRIX_PAGE} html { font-size: 17px !important; } ${DOT_MATRIX_RULES} ${WIDE_RECEIPT_RULES} }`;
}

/** Styles added to a ready-made print page (slips, summaries, pre-order bills). */
export function documentPrintCss(format: PaperFormat): string {
  if (format === 'DOT_MATRIX') {
    // The printable width of 9.5" paper is a little wider than A4, so the page is scaled up a touch
    return `${DOT_MATRIX_PAGE} html { zoom: 1.1; } ${DOT_MATRIX_RULES}`;
  }
  if (format === 'THERMAL_80') return '@page { size: 80mm auto; margin: 2mm; }';
  return '@page { size: A4 portrait; margin: 12mm; }';
}

/**
 * Apply the chosen paper's print styles to the current screen. Returns a function that
 * removes them again. The style goes at the very end of the page so it wins over the
 * app's own print rules.
 */
export function applyScreenPrintFormat(format: PaperFormat): () => void {
  const css = screenPrintCss(format);
  if (!css) return () => {};
  const style = document.createElement('style');
  style.setAttribute('data-print-format', format);
  style.textContent = css;
  document.body.appendChild(style);
  return () => style.remove();
}

/** Wait until React has drawn a change (for example, switching a bill to its full-page layout). */
export const nextPaint = () =>
  new Promise<void>(resolve => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    // Browsers pause drawing in background tabs: never wait more than a moment
    window.setTimeout(finish, 150);
  });
