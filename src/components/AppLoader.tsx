import React, { useId } from 'react';

/**
 * The app's loading animation (the logo drawing itself in and running off).
 * Size it with width/height classes (w-5 h-5, w-12 h-12 ...). It takes the colour of the text around
 * it (or a text-* class), so it suits light and dark buttons alike. The animation rules are in index.css.
 */
export const AppLoader: React.FC<{ className?: string; label?: string }> = ({ className = 'w-5 h-5', label = 'Loading' }) => {
  // Each loader needs its own clip and mask ids so several can be on screen together
  const id = `ldr${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <svg className={`app-loader shrink-0 ${className}`} viewBox="336 260 352 352" fill="none" role="img" aria-label={label}>
      <defs>
        <clipPath id={`${id}-cut`}><path d="M336 260H688V612H453.4L535.1 470.5L336 470.5Z" /></clipPath>
        <mask id={`${id}-gap`} maskUnits="userSpaceOnUse" x="336" y="260" width="352" height="352">
          <path fill="#fff" d="M336 260H688V612H336Z" />
          <path fill="#000" d="M494.2 440H511L494.8 468H478Z" />
        </mask>
      </defs>
      <g mask={`url(#${id}-gap)`}>
        <path className="dbp-line dbp-inner" pathLength={1} d="M459 548.5L519.5 443.7Q526.5 431.5 519.5 419.5L474 339H551Q562 339 567.5 348.5L589.5 386.5Q595 396 589.5 405.5L567.5 443.5Q562 453 551 453H473Q450 453 439 472L375.2 584.7" />
      </g>
      <g clipPath={`url(#${id}-cut)`}>
        <path className="dbp-line dbp-outer" pathLength={1} d="M500 508H552A72 72 0 0 0 614.4 472L640.4 427A62 62 0 0 0 640.4 365L614.4 320A72 72 0 0 0 552 284H382L448 398.5" />
      </g>
      <circle className="dbp-dot" cx="440.3" cy="582.3" r="13" />
    </svg>
  );
};

/** A loader with a message under it, for a page or a section that is loading. */
export const LoadingBlock: React.FC<{ text?: React.ReactNode; className?: string; loaderClassName?: string }> = ({
  text, className = 'py-12', loaderClassName = 'w-12 h-12 text-[#0C3B9B]'
}) => (
  <div className={`flex flex-col items-center justify-center gap-3 text-center text-slate-500 ${className}`} role="status">
    <AppLoader className={loaderClassName} />
    {text && <div className="text-xs font-medium">{text}</div>}
  </div>
);
