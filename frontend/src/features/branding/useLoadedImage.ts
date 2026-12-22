import { useState } from 'react';

/**
 * An image that may not load (deleted, offline, blocked): undefined once it has
 * failed, so what is shown instead takes its place rather than a broken picture.
 */
export function useLoadedImage(src: string | undefined): { src: string | undefined; onError: () => void } {
  const [failed, setFailed] = useState<string>();
  return { src: src === failed ? undefined : src, onError: () => setFailed(src) };
}
