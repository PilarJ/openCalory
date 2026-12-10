"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  AnimatePresence,
  LayoutGroup,
  MotionConfig,
  motion,
  useReducedMotion,
  useSpring,
  type HTMLMotionProps,
  type Variants,
} from "motion/react";
import {
  DURATION_PAGE,
  DURATION_UI,
  EASE_EXPRESSIVE,
  SPRING_EXPRESSIVE,
  SPRING_SHEET,
  SPRING_SNAPPY,
  isTestEnvironment,
  type TransitionDirection,
} from "@/lib/motion";

export function MotionRoot({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={SPRING_EXPRESSIVE}>
      <LayoutGroup id="opencalory-root">{children}</LayoutGroup>
    </MotionConfig>
  );
}

export function PageTransitionStage({
  routeKey,
  direction,
  className = "",
  children,
}: {
  routeKey: string;
  direction: TransitionDirection;
  className?: string;
  children: React.ReactNode;
}) {
  const prefersReduced = useReducedMotion();
  const isTest = isTestEnvironment();
  const staticMode = prefersReduced || isTest;
  const xOffset = staticMode ? 0 : direction === "forward" ? 20 : direction === "backward" ? -20 : 0;

  return (
    <motion.main
      key={routeKey}
      style={{ viewTransitionName: "route-stage" }}
      initial={isTest ? false : { opacity: 0, x: xOffset, y: staticMode || direction ? 0 : 12, scale: staticMode ? 1 : 0.985 }}
      animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
      transition={{ duration: prefersReduced ? 0.12 : DURATION_PAGE, ease: EASE_EXPRESSIVE }}
      className={className}
    >
      {children}
    </motion.main>
  );
}

const staggerParentVariants: Variants = {
  hidden: {},
  visible: { transition: { staggerChildren: 0.04, delayChildren: 0.02 } },
};

const staggerChildVariants: Variants = {
  hidden: { opacity: 0, y: 26, scale: 0.97 },
  visible: { opacity: 1, y: 0, scale: 1, transition: SPRING_EXPRESSIVE },
};

export function PageStagger({ children, className = "", ...rest }: HTMLMotionProps<"div">) {
  return (
    <motion.div
      variants={staggerParentVariants}
      initial={isTestEnvironment() ? false : "hidden"}
      animate="visible"
      className={className}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

export function StaggerItem({ children, className = "", ...rest }: HTMLMotionProps<"div">) {
  return (
    <motion.div variants={isTestEnvironment() ? undefined : staggerChildVariants} className={className} {...rest}>
      {children}
    </motion.div>
  );
}

export function ScrollReveal({
  children,
  className = "",
  delay = 0,
  y = 36,
  ...rest
}: HTMLMotionProps<"div"> & { delay?: number; y?: number }) {
  const prefersReduced = useReducedMotion();
  if (isTestEnvironment()) {
    return <div className={className} {...(rest as React.HTMLAttributes<HTMLDivElement>)}>{children as React.ReactNode}</div>;
  }
  return (
    <motion.div
      initial={{ opacity: 0, y: prefersReduced ? 0 : y, scale: prefersReduced ? 1 : 0.96 }}
      whileInView={{ opacity: 1, y: 0, scale: 1 }}
      viewport={{ once: true, amount: 0.12 }}
      transition={{ duration: prefersReduced ? 0.16 : 0.46, delay, ease: EASE_EXPRESSIVE }}
      className={className}
      {...rest}
    >
      {children}
    </motion.div>
  );
}

export function AnimatedNumber({
  value,
  format = (n: number) => Math.round(n).toLocaleString("en-US"),
  className = "",
}: {
  value: number;
  format?: (val: number) => string;
  className?: string;
}) {
  const safeTarget = Number.isFinite(value) ? value : 0;
  const skipAnimation = Boolean(useReducedMotion()) || isTestEnvironment();
  const spring = useSpring(skipAnimation ? safeTarget : 0, { stiffness: 180, damping: 26, mass: 0.9 });
  const [display, setDisplay] = useState<string>(() => format(safeTarget));
  const formatRef = useRef(format);

  useEffect(() => { formatRef.current = format; }, [format]);
  useEffect(() => {
    if (skipAnimation) spring.jump(safeTarget);
    else spring.set(safeTarget);
  }, [safeTarget, skipAnimation, spring]);
  useEffect(() => {
    if (skipAnimation) return;
    return spring.on("change", (latest) => setDisplay(formatRef.current(latest)));
  }, [skipAnimation, spring]);

  return <span className={className}>{skipAnimation ? format(safeTarget) : display}</span>;
}

export function MotionModalOverlay({
  open,
  onClose,
  ariaLabel,
  dataTestId,
  align = "sheet",
  panelClassName = "",
  backdropClassName = "",
  panelRef,
  children,
}: {
  open: boolean;
  onClose?: () => void;
  ariaLabel: string;
  dataTestId?: string;
  align?: "sheet" | "center" | "top";
  panelClassName?: string;
  backdropClassName?: string;
  panelRef?: React.Ref<HTMLDivElement>;
  children: React.ReactNode;
}) {
  const prefersReduced = useReducedMotion();
  const isTest = isTestEnvironment();
  const staticMode = prefersReduced || isTest;

  const containerAlign =
    align === "top"
      ? "items-start justify-center pt-[10vh] sm:pt-[14vh] px-4"
      : align === "center"
        ? "items-end sm:items-center justify-center p-4 sm:p-6"
        : "flex-col justify-end sm:items-center sm:justify-center sm:p-6";

  const initialPanel = staticMode
    ? { opacity: 0 }
    : align === "top"
      ? { opacity: 0, y: -24, scale: 0.95 }
      : { opacity: 0, y: 48, scale: 0.94 };

  const exitPanel = staticMode
    ? { opacity: 0 }
    : align === "top"
      ? { opacity: 0, y: -16, scale: 0.96 }
      : { opacity: 0, y: 36, scale: 0.95 };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          data-testid={dataTestId}
          initial={isTest ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={isTest ? undefined : { opacity: 0 }}
          transition={{ duration: prefersReduced ? 0.14 : 0.28, ease: EASE_EXPRESSIVE }}
          className={`modal-viewport-overlay z-50 flex ${containerAlign} bg-black/72 ${backdropClassName}`}
          onClick={onClose}
        >
          <motion.div
            ref={panelRef}
            initial={isTest ? false : initialPanel}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={isTest ? undefined : exitPanel}
            transition={prefersReduced ? { duration: 0.15 } : SPRING_SHEET}
            className={panelClassName}
            onClick={(e) => e.stopPropagation()}
          >
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function ShakeOnError({
  shakeKey,
  className = "",
  children,
}: {
  shakeKey: string | number | null | undefined;
  className?: string;
  children: React.ReactNode;
}) {
  const prefersReduced = useReducedMotion();
  const isTest = isTestEnvironment();
  return (
    <motion.div
      key={shakeKey ? String(shakeKey) : "idle"}
      initial={isTest || !shakeKey ? false : { opacity: 0, y: -6 }}
      animate={shakeKey && !prefersReduced && !isTest ? { opacity: 1, y: 0, x: [-8, 8, -6, 6, -3, 3, 0] } : { opacity: 1, y: 0, x: 0 }}
      transition={{ duration: DURATION_UI, ease: EASE_EXPRESSIVE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export const TACTILE_BUTTON_MOTION = {
  whileHover: { scale: 1.035, y: -1.5 },
  whileTap: { scale: 0.94 },
  transition: SPRING_SNAPPY,
} as const;

export const TACTILE_CARD_MOTION = {
  whileHover: { y: -5, scale: 1.01 },
  whileTap: { scale: 0.985 },
  transition: SPRING_EXPRESSIVE,
} as const;
