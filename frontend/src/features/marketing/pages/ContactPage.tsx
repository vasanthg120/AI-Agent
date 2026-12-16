import { useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import axios from 'axios';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { FiAlertCircle, FiArrowRight, FiCheck, FiCheckCircle } from 'react-icons/fi';
import { Button, Input } from '@/components/ui';
import { contactService } from '@/services/contactService';
import { CONTACT_COPY, EMPLOYEE_RANGES, INDUSTRIES } from '../content/contact';
import { MARKETING_ROUTES } from '../content/site';
import { MK_EASE, Reveal } from '../components/Reveal';
import { usePageMeta } from '../components/usePageMeta';
import mk from '../marketing.module.css';
import styles from './ContactPage.module.css';

// Mirrors backend/src/contact/dto/create-contact-inquiry.dto.ts, so people see
// problems as they type rather than after sending.
const PHONE = /^\+?[0-9][0-9\s().-]{5,22}$/;
const WEBSITE = /^(https?:\/\/)?([\w-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i;

const schema = z.object({
  fullName: z.string().trim().min(2, 'Please enter your full name.').max(100, 'That name is too long.'),
  email: z.string().trim().min(1, 'Please enter your business email.').email('Enter a valid email address.').max(254),
  companyName: z.string().trim().min(2, 'Please enter your company name.').max(120),
  phone: z.string().trim().regex(PHONE, 'Enter a valid phone number, e.g. +61 2 9876 5432.'),
  companyWebsite: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === '' || WEBSITE.test(v), 'Enter a valid website, e.g. example.com.'),
  industry: z.enum(INDUSTRIES, { errorMap: () => ({ message: 'Please choose your industry.' }) }),
  employees: z.union([z.enum(EMPLOYEE_RANGES), z.literal('')]),
  subject: z.string().trim().min(3, 'Please add a short subject.').max(150),
  message: z.string().trim().min(10, 'Tell us a little more (at least 10 characters).').max(5000, 'Please keep it under 5,000 characters.'),
  nickname: z.string().max(200).optional(),
});

type FormValues = z.infer<typeof schema>;

type Status = { kind: 'idle' } | { kind: 'success'; reference: string } | { kind: 'error'; message: string };

function errorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    if (!err.response) return 'We couldn’t reach our servers. Check your connection and try again.';
    if (err.response.status === 429) return 'You’ve sent several messages in a short time. Please wait a few minutes and try again.';
    if (err.response.status === 400) {
      const msg = (err.response.data as { message?: string | string[] })?.message;
      const first = Array.isArray(msg) ? msg[0] : msg;
      return first ? `Please check your details: ${first}` : 'Please check your details and try again.';
    }
  }
  return 'Something went wrong while sending your message. Please try again in a moment.';
}

function Select({
  label,
  error,
  options,
  placeholder,
  ...rest
}: React.SelectHTMLAttributes<HTMLSelectElement> & { label: string; error?: string; options: readonly string[]; placeholder: string }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.label}>
        {label}
      </label>
      <select
        id={id}
        className={clsx(styles.select, error && styles.invalid)}
        aria-invalid={!!error || undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        {...rest}
      >
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
      {error && (
        <span id={`${id}-error`} className={styles.error} role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

export function ContactPage() {
  usePageMeta({
    title: 'Contact Us',
    description: 'Talk to the Haive AI team. Book a demo or tell us about your business and see how an AI workforce can help your team operate smarter.',
    path: MARKETING_ROUTES.contact,
  });

  const [params] = useSearchParams();
  const topic = params.get('topic');
  const openedAt = useRef(Date.now());
  const messageId = useId();
  const [status, setStatus] = useState<Status>({ kind: 'idle' });

  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: 'onTouched',
    defaultValues: {
      fullName: '',
      email: '',
      companyName: '',
      phone: '',
      companyWebsite: '',
      industry: '' as FormValues['industry'],
      employees: '',
      subject: (topic && CONTACT_COPY.topics[topic]) || '',
      message: '',
      nickname: '',
    },
  });

  const messageLength = watch('message')?.length ?? 0;

  const onSubmit = async (values: FormValues) => {
    setStatus({ kind: 'idle' });
    try {
      const result = await contactService.submit({
        ...values,
        companyWebsite: values.companyWebsite || undefined,
        employees: values.employees || undefined,
        elapsedMs: Date.now() - openedAt.current,
      });
      setStatus({ kind: 'success', reference: result.reference });
      reset();
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    }
  };

  return (
    <>
      <section className={clsx(mk.pageHero, styles.hero)} aria-labelledby="mk-contact-title">
        <div className={mk.backdrop} aria-hidden />
        <div className={clsx(mk.container, mk.pageHeroInner)}>
          <span className={mk.eyebrow}>{CONTACT_COPY.eyebrow}</span>
          <h1 id="mk-contact-title" className={mk.h1}>
            {CONTACT_COPY.title}
          </h1>
          <p className={mk.lead}>{CONTACT_COPY.lead}</p>
        </div>
      </section>

      <section className={clsx(mk.sectionLight, styles.body)}>
        <div className={clsx(mk.container, styles.grid)}>
          <Reveal className={styles.aside}>
            <h2 className={styles.asideTitle}>What happens next</h2>
            <ol className={styles.steps}>
              {CONTACT_COPY.expectations.map((e, i) => (
                <li key={e.title}>
                  <span className={styles.stepNum}>{i + 1}</span>
                  <span>
                    <strong>{e.title}</strong>
                    <span>{e.text}</span>
                  </span>
                </li>
              ))}
            </ol>
            <div className={styles.asideNote}>
              <p>Prefer to explore first?</p>
              <Link to={MARKETING_ROUTES.product} className={mk.textLink}>
                See the product overview <FiArrowRight aria-hidden />
              </Link>
            </div>
          </Reveal>

          <Reveal delay={0.08} className={clsx(mk.card, styles.formCard)}>
            <AnimatePresence mode="wait" initial={false}>
              {status.kind === 'success' ? (
                <motion.div
                  key="done"
                  className={styles.success}
                  role="status"
                  initial={{ opacity: 0, scale: 0.97 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.4, ease: MK_EASE }}
                >
                  <span className={styles.successIcon}>
                    <FiCheckCircle aria-hidden />
                  </span>
                  <h2 className={styles.successTitle}>{CONTACT_COPY.success.title}</h2>
                  <p>{CONTACT_COPY.success.text}</p>
                  <p className={styles.reference}>
                    Reference <strong>{status.reference}</strong>
                  </p>
                  <div className={mk.ctaRow}>
                    <Link to={MARKETING_ROUTES.product} className={clsx(mk.btn, mk.btnPrimary)}>
                      Explore the product <FiArrowRight aria-hidden />
                    </Link>
                    <button type="button" className={clsx(mk.btn, mk.btnGhostLight)} onClick={() => setStatus({ kind: 'idle' })}>
                      Send another message
                    </button>
                  </div>
                </motion.div>
              ) : (
                <motion.form
                  key="form"
                  className={styles.form}
                  onSubmit={handleSubmit(onSubmit)}
                  noValidate
                  aria-describedby="mk-contact-required"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.25 }}
                >
                  <div className={styles.formHead}>
                    <h2 className={styles.formTitle}>Tell us about your business</h2>
                    <p id="mk-contact-required" className={styles.required}>
                      All fields are required unless marked optional.
                    </p>
                  </div>

                  {status.kind === 'error' && (
                    <div className={styles.alert} role="alert">
                      <FiAlertCircle aria-hidden /> {status.message}
                    </div>
                  )}

                  <div className={styles.row}>
                    <Input label="Full name" autoComplete="name" error={errors.fullName?.message} {...register('fullName')} />
                    <Input
                      label="Business email"
                      type="email"
                      autoComplete="email"
                      inputMode="email"
                      error={errors.email?.message}
                      {...register('email')}
                    />
                  </div>
                  <div className={styles.row}>
                    <Input label="Company name" autoComplete="organization" error={errors.companyName?.message} {...register('companyName')} />
                    <Input
                      label="Phone number"
                      type="tel"
                      autoComplete="tel"
                      inputMode="tel"
                      error={errors.phone?.message}
                      {...register('phone')}
                    />
                  </div>
                  <div className={styles.row}>
                    <Input
                      label="Company website (optional)"
                      type="url"
                      inputMode="url"
                      autoComplete="url"
                      placeholder="example.com"
                      error={errors.companyWebsite?.message}
                      {...register('companyWebsite')}
                    />
                    <Select label="Industry" placeholder="Choose an industry" options={INDUSTRIES} error={errors.industry?.message} {...register('industry')} />
                  </div>
                  <div className={styles.row}>
                    <Select
                      label="Number of employees (optional)"
                      placeholder="Choose a range"
                      options={EMPLOYEE_RANGES}
                      error={errors.employees?.message}
                      {...register('employees')}
                    />
                    <Input label="Subject" error={errors.subject?.message} {...register('subject')} />
                  </div>

                  <div className={styles.field}>
                    <label htmlFor={messageId} className={styles.label}>
                      Message
                    </label>
                    <textarea
                      id={messageId}
                      rows={6}
                      className={clsx(styles.textarea, errors.message && styles.invalid)}
                      placeholder="What would you like Haive to help your team with?"
                      aria-invalid={!!errors.message || undefined}
                      aria-describedby={errors.message ? `${messageId}-error` : `${messageId}-count`}
                      {...register('message')}
                    />
                    <div className={styles.fieldFoot}>
                      {errors.message ? (
                        <span id={`${messageId}-error`} className={styles.error} role="alert">
                          {errors.message.message}
                        </span>
                      ) : (
                        <span />
                      )}
                      <span id={`${messageId}-count`} className={styles.count}>
                        {messageLength.toLocaleString()} / 5,000
                      </span>
                    </div>
                  </div>

                  {/* Spam trap: invisible to people and screen readers, filled in by bots. */}
                  <div className={styles.trap} aria-hidden>
                    <label>
                      Leave this field empty
                      <input type="text" tabIndex={-1} autoComplete="off" {...register('nickname')} />
                    </label>
                  </div>

                  <div className={styles.submitRow}>
                    <p className={styles.consent}>
                      By sending this form you agree to our <Link to={MARKETING_ROUTES.privacy}>Privacy Policy</Link>.
                    </p>
                    <Button type="submit" size="lg" className={styles.submit} loading={isSubmitting} rightIcon={<FiArrowRight aria-hidden />}>
                      {isSubmitting ? 'Sending…' : 'Send message'}
                    </Button>
                  </div>
                  <ul className={styles.assure}>
                    <li>
                      <FiCheck aria-hidden /> No spam, ever
                    </li>
                    <li>
                      <FiCheck aria-hidden /> Your details stay with Haive
                    </li>
                  </ul>
                </motion.form>
              )}
            </AnimatePresence>
          </Reveal>
        </div>
      </section>
    </>
  );
}
