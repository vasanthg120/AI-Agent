import type { ReactNode } from 'react';
import { motion } from 'framer-motion';

export const MK_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

interface RevealProps {
  children: ReactNode;
  className?: string;
  delay?: number;
  /** Distance travelled upward while fading in, in pixels. */
  y?: number;
  as?: 'div' | 'li' | 'section' | 'article';
}

/**
 * Fades and lifts its content into place the first time it scrolls into view.
 * Transform and opacity only (no layout shift); MotionConfig reducedMotion="user"
 * in the layout turns the movement off for people who ask for less motion.
 */
export function Reveal({ children, className, delay = 0, y = 24, as = 'div' }: RevealProps) {
  const Component = motion[as];
  return (
    <Component
      className={className}
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '0px 0px -12% 0px' }}
      transition={{ duration: 0.7, delay, ease: MK_EASE }}
    >
      {children}
    </Component>
  );
}
