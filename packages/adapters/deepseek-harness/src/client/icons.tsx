export interface IconProps {
  size?: number;
  className?: string;
}

function baseProps({ size = 16, className }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true,
    focusable: 'false',
    style: { display: 'block', flex: 'none' },
  };
}

export function IconShield(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M12 3.2 19 6v5.1c0 4.2-2.8 7.3-7 9.7-4.2-2.4-7-5.5-7-9.7V6l7-2.8Z" />
      <path d="m8.7 11.8 2.2 2.2 4.4-4.6" />
    </svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M20 11a8 8 0 0 0-14.6-3.6L4 9" />
      <path d="M4 5v4h4" />
      <path d="M4 13a8 8 0 0 0 14.6 3.6L20 15" />
      <path d="M20 19v-4h-4" />
    </svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="11" cy="11" r="6.4" />
      <path d="m16 16 4 4" />
    </svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m5 12.5 4.3 4.3L19 7" />
    </svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m6 9.5 6 6 6-6" />
    </svg>
  );
}

export function IconArrowUpRight(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M7 17 17 7" />
      <path d="M8.5 7H17v8.5" />
    </svg>
  );
}

export function IconQuestion(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M9.4 9.2a2.6 2.6 0 1 1 3.9 2.3c-.8.5-1.3 1.1-1.3 2" />
      <circle cx="12" cy="17.1" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M3.5 7.2A1.7 1.7 0 0 1 5.2 5.5h4l1.7 2h7.9a1.7 1.7 0 0 1 1.7 1.7v7.6a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.2Z" />
    </svg>
  );
}

export function IconMessage(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M4.5 6.8A1.8 1.8 0 0 1 6.3 5h11.4a1.8 1.8 0 0 1 1.8 1.8v7.4a1.8 1.8 0 0 1-1.8 1.8H11l-3.7 2.8V16H6.3a1.8 1.8 0 0 1-1.8-1.8V6.8Z" />
    </svg>
  );
}

export function IconClock(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 1.8" />
    </svg>
  );
}

export function IconHash(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M9.5 4.5 8 19.5M16 4.5l-1.5 15M4.5 9.5h15M4 14.5h15" />
    </svg>
  );
}

export function IconInfo(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5" />
      <circle cx="12" cy="8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconWarning(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M12 4.2 20.2 18.6H3.8L12 4.2Z" />
      <path d="M12 9.3v4.4" />
      <circle cx="12" cy="16.1" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconCheckCircle(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m8.2 12.3 2.6 2.6 5-5.2" />
    </svg>
  );
}

export function IconAlertCircle(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.8v5" />
      <circle cx="12" cy="16.1" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconChart(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M4.5 19.5h15" />
      <path d="M7.5 16.5v-5M12 16.5V6.5M16.5 16.5V9.5" />
    </svg>
  );
}

export function IconTrend(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m4 15.5 4.6-4.6 3.2 3.2L19 7.2" />
      <path d="M14.5 7.2H19V11.7" />
    </svg>
  );
}

export function IconList(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M8.5 7h11M8.5 12h11M8.5 17h11" />
      <circle cx="4.8" cy="7" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.8" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.8" cy="17" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconTarget(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="12" cy="12" r="8.2" />
      <circle cx="12" cy="12" r="3.4" />
      <circle cx="12" cy="12" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconInbox(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M4 13.2 6.2 5.8A1.5 1.5 0 0 1 7.6 4.8h8.8a1.5 1.5 0 0 1 1.4 1l2.2 7.4v4.2a1.6 1.6 0 0 1-1.6 1.6H5.6A1.6 1.6 0 0 1 4 17.4v-4.2Z" />
      <path d="M4.3 13.4h4.2l1 2h5l1-2h4.2" />
    </svg>
  );
}

export function IconUnplugged(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M9 7.5V4.8M15 7.5V4.8" />
      <path d="M7 7.5h10v4.2a5 5 0 0 1-10 0V7.5Z" />
      <path d="M12 16.7v2.5" />
      <path d="m5 5 14 14" />
    </svg>
  );
}

export function IconActivity(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M3.5 12h4l2.2-6 4.2 12 2.3-6h4.3" />
    </svg>
  );
}
