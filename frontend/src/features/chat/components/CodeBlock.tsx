import { useEffect, useRef, useState, Children, isValidElement } from 'react';
import type { ReactNode } from 'react';
import toast from 'react-hot-toast';
import { FiCopy, FiCheck } from 'react-icons/fi';
import styles from './CodeBlock.module.css';

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

export interface CodeBlockProps {
  language: string;
  children: ReactNode;
  codeClassName?: string;
}

export function CodeBlock({ language, children, codeClassName }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(extractText(children));
    } catch {
      toast.error('Could not copy — select the code and copy it instead.');
      return;
    }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className={styles.block}>
      <div className={styles.header}>
        <span className={styles.language}>{language || 'text'}</span>
        <button
          type="button"
          className={styles.copyButton}
          data-copied={copied || undefined}
          onClick={handleCopy}
          aria-label={copied ? 'Copied' : `Copy ${language || 'code'}`}
        >
          <span key={copied ? 'done' : 'copy'} className={styles.copyIcon} aria-hidden>
            {copied ? <FiCheck /> : <FiCopy />}
          </span>
          <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre className={styles.pre}>
        <code className={codeClassName}>{Children.toArray(children)}</code>
      </pre>
    </div>
  );
}
