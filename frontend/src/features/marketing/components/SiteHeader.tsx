import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import clsx from "clsx";
import { FiArrowRight, FiChevronDown, FiMenu, FiX } from "react-icons/fi";
import { useAuthStore } from "@/stores/authStore";
import { homePath } from "@/utils/access";
import {
  APP_LINKS,
  MARKETING_ROUTES,
  PRIMARY_NAV,
  PRODUCT_MODULES,
  productAnchor,
} from "../content/site";
import { BrandMark } from "./BrandMark";
import { MK_EASE } from "./Reveal";
import mk from "../marketing.module.css";
import styles from "./SiteHeader.module.css";

const platform = PRODUCT_MODULES.filter((m) => m.group === "platform");
const modules = PRODUCT_MODULES.filter((m) => m.group === "modules");

function useScrolled(threshold = 8) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > threshold);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [threshold]);
  return scrolled;
}

/** Sign in, or straight back into the app for someone already signed in. */
function useAccountLink() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const user = useAuthStore((s) => s.user);
  return isAuthenticated
    ? { to: homePath(user), label: "Open Haive" }
    : { to: APP_LINKS.signIn, label: "Sign In" };
}

export function SiteHeader() {
  const scrolled = useScrolled();
  const location = useLocation();
  const account = useAccountLink();
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuId = useId();
  const productButton = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);

  // Any navigation closes whatever is open.
  useEffect(() => {
    setMenuOpen(false);
    setMobileOpen(false);
  }, [location.pathname, location.hash]);

  const closeMenu = useCallback((returnFocus: boolean) => {
    setMenuOpen(false);
    if (returnFocus) productButton.current?.focus();
  }, []);

  // Escape and clicks outside close the Product menu.
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu(true);
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !productButton.current?.contains(t))
        closeMenu(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menuOpen, closeMenu]);

  // Arrow keys move between the menu's links.
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const links = Array.from(
      menuRef.current?.querySelectorAll<HTMLAnchorElement>("a") ?? [],
    );
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    e.preventDefault();
    const next =
      e.key === "ArrowDown"
        ? (i + 1) % links.length
        : (i - 1 + links.length) % links.length;
    links[next]?.focus();
  };

  const onButtonKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setMenuOpen(true);
      requestAnimationFrame(() =>
        menuRef.current?.querySelector<HTMLAnchorElement>("a")?.focus(),
      );
    }
  };

  // Hover opens on devices that hover; a short delay stops it flickering shut.
  const hoverOpen = () => {
    if (!window.matchMedia("(hover: hover)").matches) return;
    window.clearTimeout(hoverTimer.current);
    setMenuOpen(true);
  };
  const hoverClose = () => {
    if (!window.matchMedia("(hover: hover)").matches) return;
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setMenuOpen(false), 160);
  };

  const isHomeActive = location.pathname === "/" && !location.hash;

  // The mobile panel sits beside the header, not inside it: the header's
  // backdrop-filter would otherwise become the panel's containing block.
  return (
    <>
      <header
        className={clsx(
          styles.header,
          (scrolled || mobileOpen) && styles.scrolled,
        )}
      >
        <div className={clsx(mk.container, styles.bar)}>
          <Link
            to={MARKETING_ROUTES.home}
            className={styles.brand}
            aria-label="Haive AI home"
          >
            <BrandMark />
          </Link>

          <nav className={styles.nav} aria-label="Main">
            <ul className={styles.navList}>
              {PRIMARY_NAV.map((item) =>
                "menu" in item ? (
                  <li
                    key="product"
                    className={styles.productItem}
                    onMouseEnter={hoverOpen}
                    onMouseLeave={hoverClose}
                  >
                    <button
                      ref={productButton}
                      type="button"
                      className={clsx(
                        styles.navLink,
                        (menuOpen ||
                          location.pathname === MARKETING_ROUTES.product) &&
                          styles.navActive,
                      )}
                      aria-expanded={menuOpen}
                      aria-controls={menuId}
                      onClick={() => setMenuOpen((o) => !o)}
                      onKeyDown={onButtonKeyDown}
                    >
                      Product
                      <FiChevronDown
                        className={clsx(
                          styles.chevron,
                          menuOpen && styles.chevronOpen,
                        )}
                        aria-hidden
                      />
                    </button>
                    <AnimatePresence>
                      {menuOpen && (
                        <motion.div
                          ref={menuRef}
                          id={menuId}
                          className={styles.menu}
                          initial={{ opacity: 0, y: -6, scale: 0.985 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, y: -4, scale: 0.99 }}
                          transition={{ duration: 0.2, ease: MK_EASE }}
                          onKeyDown={onMenuKeyDown}
                        >
                          <div className={styles.menuGrid}>
                            <div>
                              <p className={styles.menuHeading}>Platform</p>
                              <ul className={styles.menuList}>
                                {platform.map((m) => (
                                  <MenuEntry
                                    key={m.id}
                                    id={m.id}
                                    name={m.name}
                                    line={m.menuLine}
                                    Icon={m.icon}
                                  />
                                ))}
                              </ul>
                            </div>
                            <div>
                              <p className={styles.menuHeading}>Modules</p>
                              <ul
                                className={clsx(
                                  styles.menuList,
                                  styles.menuListTwo,
                                )}
                              >
                                {modules.map((m) => (
                                  <MenuEntry
                                    key={m.id}
                                    id={m.id}
                                    name={m.name}
                                    line={m.menuLine}
                                    Icon={m.icon}
                                    compact
                                  />
                                ))}
                              </ul>
                            </div>
                          </div>
                          <div className={styles.menuFoot}>
                            <span>
                              One platform for your AI workforce, from first
                              enquiry to end-of-day report.
                            </span>
                            <Link
                              to={MARKETING_ROUTES.product}
                              className={styles.menuFootLink}
                            >
                              Product overview <FiArrowRight aria-hidden />
                            </Link>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </li>
                ) : (
                  <li key={item.label}>
                    <NavLink
                      to={item.to}
                      className={({ isActive }) =>
                        clsx(
                          styles.navLink,
                          (item.to === "/"
                            ? isHomeActive
                            : isActive && !item.to.includes("#")) &&
                            styles.navActive,
                        )
                      }
                      end
                    >
                      {item.label}
                    </NavLink>
                  </li>
                ),
              )}
            </ul>
          </nav>

          <div className={styles.actions}>
            <Link to={account.to} className={styles.signIn}>
              {account.label}
            </Link>
            <Link
              to={APP_LINKS.bookDemo}
              className={clsx(mk.btn, mk.btnPrimary, mk.btnSm, styles.cta)}
            >
              Book a Demo
            </Link>
            <button
              type="button"
              className={styles.burger}
              aria-label={mobileOpen ? "Close menu" : "Open menu"}
              aria-expanded={mobileOpen}
              aria-controls="mk-mobile-nav"
              onClick={() => setMobileOpen((o) => !o)}
            >
              {mobileOpen ? <FiX aria-hidden /> : <FiMenu aria-hidden />}
            </button>
          </div>
        </div>
      </header>
      <MobileNav
        open={mobileOpen}
        onClose={() => setMobileOpen(false)}
        account={account}
      />
    </>
  );
}

function MenuEntry({
  id,
  name,
  line,
  Icon,
  compact,
}: {
  id: (typeof PRODUCT_MODULES)[number]["id"];
  name: string;
  line: string;
  Icon: (typeof PRODUCT_MODULES)[number]["icon"];
  compact?: boolean;
}) {
  return (
    <li>
      <Link
        to={productAnchor(id)}
        className={clsx(styles.menuLink, compact && styles.menuLinkCompact)}
      >
        <span className={styles.menuIcon}>
          <Icon aria-hidden />
        </span>
        <span className={styles.menuText}>
          <span className={styles.menuName}>{name}</span>
          {!compact && <span className={styles.menuLine}>{line}</span>}
        </span>
      </Link>
    </li>
  );
}

function MobileNav({
  open,
  onClose,
  account,
}: {
  open: boolean;
  onClose: () => void;
  account: { to: string; label: string };
}) {
  const [productOpen, setProductOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  // The page behind stays put while the menu is open; Escape closes it.
  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    requestAnimationFrame(() =>
      panel.current?.querySelector<HTMLElement>("a, button")?.focus(),
    );
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          id="mk-mobile-nav"
          ref={panel}
          className={styles.mobile}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <nav
            aria-label="Mobile"
            className={clsx(mk.container, styles.mobileInner)}
          >
            <ul className={styles.mobileList}>
              {PRIMARY_NAV.map((item, i) => (
                <motion.li
                  key={item.label}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.03 * i, duration: 0.3, ease: MK_EASE }}
                >
                  {"menu" in item ? (
                    <>
                      <button
                        type="button"
                        className={styles.mobileLink}
                        aria-expanded={productOpen}
                        onClick={() => setProductOpen((o) => !o)}
                      >
                        Product
                        <FiChevronDown
                          className={clsx(
                            styles.chevron,
                            productOpen && styles.chevronOpen,
                          )}
                          aria-hidden
                        />
                      </button>
                      <AnimatePresence initial={false}>
                        {productOpen && (
                          <motion.ul
                            className={styles.mobileSub}
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: "auto", opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.25, ease: MK_EASE }}
                          >
                            <li>
                              <Link
                                to={MARKETING_ROUTES.product}
                                className={styles.mobileSubLink}
                              >
                                Product overview
                              </Link>
                            </li>
                            {PRODUCT_MODULES.map((m) => (
                              <li key={m.id}>
                                <Link
                                  to={productAnchor(m.id)}
                                  className={styles.mobileSubLink}
                                >
                                  <m.icon aria-hidden /> {m.name}
                                </Link>
                              </li>
                            ))}
                          </motion.ul>
                        )}
                      </AnimatePresence>
                    </>
                  ) : (
                    <Link to={item.to} className={styles.mobileLink}>
                      {item.label}
                    </Link>
                  )}
                </motion.li>
              ))}
            </ul>
            <div className={styles.mobileActions}>
              <Link
                to={APP_LINKS.bookDemo}
                className={clsx(mk.btn, mk.btnPrimary)}
              >
                Book a Demo
              </Link>
              <Link
                to={APP_LINKS.getStarted}
                className={clsx(mk.btn, mk.btnGhostDark)}
              >
                Get Started
              </Link>
              <Link to={account.to} className={clsx(mk.btn, mk.btnGhostDark)}>
                {account.label}
              </Link>
            </div>
          </nav>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
