import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const base = (size = 17, props?: IconProps) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  ...props,
});

/** 供应商 — 分层节点仓（Duotone） */
export function IconProviders({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M12 3.2L3.5 7.6L12 12l8.5-4.4L12 3.2z" fill="currentColor" fillOpacity="0.14" />
      <path d="M3.5 12.2L12 16.6l8.5-4.4" />
      <path d="M3.5 16.4L12 20.8l8.5-4.4" opacity="0.72" />
    </svg>
  );
}

/** 模型槽位 — 精密 2x2 路由矩阵（Duotone） */
export function IconSlots({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <rect x="3.5" y="3.5" width="7.2" height="7.2" rx="2" fill="currentColor" fillOpacity="0.16" />
      <rect x="13.3" y="3.5" width="7.2" height="7.2" rx="2" />
      <rect x="3.5" y="13.3" width="7.2" height="7.2" rx="2" />
      <rect x="13.3" y="13.3" width="7.2" height="7.2" rx="2" fill="currentColor" fillOpacity="0.10" />
    </svg>
  );
}

/** 协同编排 — 多脑星型路由节点（Duotone） */
export function IconOrchestrator({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="6.5" cy="6.5" r="2.6" fill="currentColor" fillOpacity="0.18" />
      <circle cx="17.5" cy="6.5" r="2.6" />
      <circle cx="12" cy="17.5" r="2.8" fill="currentColor" fillOpacity="0.18" />
      <path d="M8.5 8.5L10.8 14.9M15.5 8.5L13.2 14.9M9.1 6.5h5.8" />
    </svg>
  );
}

/** 能力补齐 — Dispatch 棱镜星芒（Duotone） */
export function IconCapabilities({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path
        d="M12 2.8l2.2 5.8 5.8 2.2-5.8 2.2L12 18.8l-2.2-5.8L4 10.8l5.8-2.2L12 2.8z"
        fill="currentColor"
        fillOpacity="0.15"
      />
      <circle cx="18.6" cy="18.2" r="1.7" fill="currentColor" fillOpacity="0.24" />
    </svg>
  );
}

/** 实时观测 — 精密脉冲示波框（Duotone） */
export function IconInspector({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="3.4" fill="currentColor" fillOpacity="0.09" />
      <path d="M6.2 12.2h2.7l1.8-4.2 2.6 8 1.9-3.8h2.6" />
    </svg>
  );
}

/** 多端转发 — 三协议扇出桥（Duotone） */
export function IconForwarding({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="5.5" cy="12" r="2.5" fill="currentColor" fillOpacity="0.18" />
      <circle cx="18.5" cy="6" r="2.2" />
      <circle cx="18.5" cy="12" r="2.2" fill="currentColor" fillOpacity="0.14" />
      <circle cx="18.5" cy="18" r="2.2" />
      <path d="M8 11l8.3-4.2M8 12h8.3M8 13l8.3 4.2" />
    </svg>
  );
}

/** 设置 — 精密机械刻度环（Duotone） */
export function IconSettings({ size = 17, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="12" cy="12" r="3.2" fill="currentColor" fillOpacity="0.16" />
      <path d="M12 3.2v2.1M12 18.7v2.1M4.4 7.6l1.8 1.1M17.8 15.3l1.8 1.1M4.4 16.4l1.8-1.1M17.8 8.7l1.8-1.1" />
      <circle cx="12" cy="12" r="6.8" opacity="0.5" />
    </svg>
  );
}

/** 全局体检 — 护盾脉搏（Duotone） */
export function IconHealth({ size = 15, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M12 2.8l7.4 3v5.4c0 4.6-3.1 8.4-7.4 9.8-4.3-1.4-7.4-5.2-7.4-9.8V5.8l7.4-3z" fill="currentColor" fillOpacity="0.14" />
      <path d="M8.3 12.2h2l1.2-2.8 1.6 5.2 1.2-2.4h1.5" />
    </svg>
  );
}

/** 联网搜索 — 轨道地球信标（Duotone） */
export function IconWebSearch({ size = 16, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="11" cy="11" r="7.5" fill="currentColor" fillOpacity="0.12" />
      <ellipse cx="11" cy="11" rx="3.4" ry="7.5" />
      <path d="M3.8 11h14.4" />
      <path d="M16.8 16.8l3.7 3.7" strokeWidth="2" />
    </svg>
  );
}

/** 图片生成 — 棱镜画框（Duotone） */
export function IconImageGen({ size = 16, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="3" fill="currentColor" fillOpacity="0.11" />
      <circle cx="8.6" cy="9.4" r="1.6" fill="currentColor" fillOpacity="0.3" />
      <path d="M4.2 17.5l4.8-4.6 3.4 3.1 2.8-2.6 4.6 4.1" />
    </svg>
  );
}

/** 思考防空转 — 护盾神经环（Duotone） */
export function IconThoughtGuard({ size = 16, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M12 3l7 2.8v5.2c0 4.4-2.9 8-7 9.5-4.1-1.5-7-5.1-7-9.5V5.8L12 3z" fill="currentColor" fillOpacity="0.12" />
      <circle cx="12" cy="10.8" r="2.6" fill="currentColor" fillOpacity="0.2" />
      <path d="M12 13.4v2.8" />
    </svg>
  );
}

/** 出站网络分流 — 双路信号路由（Duotone） */
export function IconNetworkRoute({ size = 16, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="5.5" cy="12" r="2.4" fill="currentColor" fillOpacity="0.18" />
      <circle cx="18.5" cy="6.8" r="2.3" fill="currentColor" fillOpacity="0.14" />
      <circle cx="18.5" cy="17.2" r="2.3" />
      <path d="M7.9 11.2c3-1.2 4.5-3.4 8.3-4.2M7.9 12.8c3 1.2 4.5 3.4 8.3 4.2" />
    </svg>
  );
}

/** 多模态附件与能力档案 — 分层文档印章（Duotone） */
export function IconAttachments({ size = 16, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M6.2 3.2h7.6l4 4v13.6H6.2V3.2z" fill="currentColor" fillOpacity="0.11" />
      <path d="M13.8 3.2v4h4M9 12.2h6M9 15.8h4" />
    </svg>
  );
}

/** 精致轻提示星标（替代原 💡 / 🎉 Emoji） */
export function IconSparkTip({ size = 14, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M12 3.5l1.7 4.6 4.6 1.7-4.6 1.7L12 16.1l-1.7-4.6-4.6-1.7 4.6-1.7L12 3.5z" fill="currentColor" fillOpacity="0.2" />
      <circle cx="18.2" cy="17.8" r="1.4" fill="currentColor" fillOpacity="0.3" />
    </svg>
  );
}
