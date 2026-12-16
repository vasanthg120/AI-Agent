import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Reveal } from './Reveal';
import mk from '../marketing.module.css';

interface SectionHeadingProps {
  eyebrow?: string;
  title: ReactNode;
  lead?: ReactNode;
  center?: boolean;
  id?: string;
  className?: string;
}

export function SectionHeading({ eyebrow, title, lead, center, id, className }: SectionHeadingProps) {
  return (
    <Reveal className={clsx(mk.headingBlock, center && mk.headingCenter, className)}>
      {eyebrow && <span className={mk.eyebrow}>{eyebrow}</span>}
      <h2 id={id} className={mk.h2}>
        {title}
      </h2>
      {lead && <p className={mk.lead}>{lead}</p>}
    </Reveal>
  );
}
