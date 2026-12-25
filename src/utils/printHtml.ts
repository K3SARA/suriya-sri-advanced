import { Capacitor } from '@capacitor/core';
import { choosePrintFormat, documentPrintCss } from './printFormat';

/**
 * Print a ready-made HTML page (a slip, bill or summary).
 *
 * In a browser this prints through a hidden frame inside the current tab, so the print
 * window always opens on top of the page the user is looking at. The old way opened a
 * separate pop-up window and called print() on it from this page: while that print
 * window was open the whole portal was blocked, and when the pop-up ended up behind
 * the main window the portal looked frozen and refreshing did not help.
 *
 * The phone apps keep the old way (a new window that prints itself), which their
 * print support expects.
 *
 * It first asks which paper to use (A4 or dot matrix) and adds that paper's layout rules.
 */
export async function printHtml(html: string): Promise<void> {
  const format = await choosePrintFormat();
  if (!format) return;
  // The printing is done here; drop any print-on-load script the page carries
  const formatStyle = `<style data-print-format="${format}">${documentPrintCss(format)}</style>`;
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  // Added last in the head so it wins over the page's own paper size
  const cleanHtml = /<\/head>/i.test(withoutScripts)
    ? withoutScripts.replace(/<\/head>/i, `${formatStyle}</head>`)
    : formatStyle + withoutScripts;

  if (Capacitor.isNativePlatform()) {
    const win = window.open('', '_blank');
    if (!win) return;
    win.document.write(cleanHtml.replace(/<\/body>/i, '<script>window.onload = function () { window.print(); }</script></body>'));
    win.document.close();
    return;
  }

  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('tabindex', '-1');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  frame.style.opacity = '0';
  frame.style.pointerEvents = 'none';
  document.body.appendChild(frame);

  const removeFrame = () => {
    // Give the browser a moment to hand the page to the printer before removing it
    window.setTimeout(() => frame.remove(), 2000);
  };

  const win = frame.contentWindow;
  const doc = frame.contentDocument || win?.document;
  if (!win || !doc) {
    frame.remove();
    return;
  }

  doc.open();
  doc.write(cleanHtml);
  doc.close();

  let printed = false;
  const doPrint = () => {
    if (printed) return;
    printed = true;
    try {
      win.focus();
      win.print();
    } catch (err) {
      console.warn('[printHtml] Printing failed', err);
    } finally {
      removeFrame();
    }
  };

  // Wait for pictures (the logo) so they appear on paper, but never longer than 2 seconds
  const images = Array.from(doc.images || []);
  const pending = images.filter(img => !img.complete);
  if (pending.length === 0) {
    window.setTimeout(doPrint, 50);
    return;
  }
  let left = pending.length;
  const oneDone = () => {
    left -= 1;
    if (left <= 0) window.setTimeout(doPrint, 50);
  };
  pending.forEach(img => {
    img.addEventListener('load', oneDone, { once: true });
    img.addEventListener('error', oneDone, { once: true });
  });
  window.setTimeout(doPrint, 2000);
}
