import { useEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import PdfWorker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker';

type Props = {
  data: Blob;
  title: string;
  startPage?: number;
  onPage?: (page: number) => void;
};

/** Draws the pages itself, because phone browsers will not show a PDF inside a page. */
export default function PdfViewer({ data, title, startPage = 1, onPage }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const report = useRef(onPage);
  report.current = onPage;
  const first = useRef(startPage);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let disposed = false;
    const worker = new PdfWorker();
    const shared = new pdfjs.PDFWorker({ port: worker as unknown as null });
    const observers: IntersectionObserver[] = [];
    let task: ReturnType<typeof pdfjs.getDocument> | undefined;
    setState('loading');
    (async () => {
      task = pdfjs.getDocument({ data: new Uint8Array(await data.arrayBuffer()), worker: shared });
      const document_ = await task.promise;
      const container = box.current;
      if (disposed || !container) return;
      container.replaceChildren();
      const sheets = await Promise.all(Array.from({ length: document_.numPages }, async (_, index) => {
        const page = await document_.getPage(index + 1);
        const size = page.getViewport({ scale: 1 });
        const sheet = document.createElement('div');
        sheet.className = 'tr-page';
        sheet.style.aspectRatio = `${size.width} / ${size.height}`;
        sheet.dataset.page = String(index + 1);
        return sheet;
      }));
      if (disposed) return;
      container.append(...sheets);
      const drawPage = async (entry: IntersectionObserverEntry) => {
        const sheet = entry.target as HTMLElement;
        if (!entry.isIntersecting || sheet.childElementCount) return;
        const page = await document_.getPage(Number(sheet.dataset.page));
        if (disposed || sheet.childElementCount) return;
        const canvas = document.createElement('canvas');
        canvas.setAttribute('aria-hidden', 'true');
        const text = document.createElement('p');
        text.className = 'visually-hidden';
        sheet.append(canvas, text);
        const scale = sheet.clientWidth / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale: scale * Math.min(window.devicePixelRatio || 1, 2) });
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvas, viewport }).promise;
        const content = await page.getTextContent();
        text.textContent = `Page ${sheet.dataset.page}. ${content.items.map((item) => ('str' in item ? item.str : '')).join(' ')}`;
      };
      const draw = new IntersectionObserver((entries) => entries.forEach((entry) => {
        // Closing the viewer cancels a page that is still being drawn.
        drawPage(entry).catch(() => { if (!disposed) setState('error'); });
      }), { root: container, rootMargin: '300px' });
      const current = new IntersectionObserver((entries) => entries.forEach((entry) => {
        if (entry.isIntersecting) report.current?.(Number((entry.target as HTMLElement).dataset.page));
      }), { root: container, rootMargin: '-45% 0px -45% 0px' });
      observers.push(draw, current);
      sheets.forEach((sheet) => { draw.observe(sheet); current.observe(sheet); });
      const resume = sheets[first.current - 1];
      if (resume && first.current > 1) container.scrollTop = resume.offsetTop - container.offsetTop;
      setState('ready');
    })().catch(() => { if (!disposed) setState('error'); });
    return () => {
      disposed = true;
      observers.forEach((observer) => observer.disconnect());
      void task?.destroy().finally(() => { shared.destroy(); worker.terminate(); });
    };
  }, [data]);

  return (
    <>
      {state === 'loading' && <p className="tr-muted" role="status">Opening the document…</p>}
      {state === 'error' && <p className="form-status form-status--error" role="alert">This PDF could not be displayed.</p>}
      <div ref={box} className="tr-pdf" role="document" aria-label={title} tabIndex={0} data-testid="viewer-training-pdf" />
    </>
  );
}
