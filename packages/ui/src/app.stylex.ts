import * as stylex from "@stylexjs/stylex";
import { tokens } from "./tokens.stylex.js";

/**
 * App-level StyleX styles: page chrome, layout, lists, tables, forms and
 * log/code surfaces. Together with `primitives.stylex.ts` this is the single
 * source of styling — pages compose these via `x(...)` in `styles.ts`.
 */
export const appStyles = stylex.create({
  // ── Page chrome ────────────────────────────────────────────────
  page: {
    minHeight: "100vh",
    display: "flex",
    flexDirection: "column",
    backgroundColor: tokens.canvas,
    color: tokens.text,
  },
  container: {
    maxWidth: "1360px",
    width: "100%",
    marginLeft: "auto",
    marginRight: "auto",
    paddingTop: tokens.space4,
    paddingBottom: tokens.space4,
    paddingLeft: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
    paddingRight: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
    flex: 1,
  },
  repoHeader: {
    backgroundColor: tokens.panel,
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: tokens.border,
    paddingTop: "14px",
  },
  repoHeaderInner: {
    maxWidth: "1360px",
    marginLeft: "auto",
    marginRight: "auto",
    paddingLeft: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
    paddingRight: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
  },
  repoTitleRow: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: tokens.space2,
    marginBottom: tokens.space1,
  },
  repoTitle: {
    margin: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.textLg,
    fontWeight: 600,
  },
  repoDesc: {
    marginTop: 0,
    marginBottom: "10px",
    color: tokens.textMuted,
    fontSize: "12.5px",
  },
  repoTabs: {
    display: "flex",
    gap: "2px",
    marginTop: tokens.space1,
    marginLeft: "-12px",
    overflowX: "auto",
    scrollbarWidth: "none",
  },
  repoTab: {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    paddingTop: "7px",
    paddingBottom: "7px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    color: {
      default: tokens.textMuted,
      ":hover": tokens.text,
    },
    fontWeight: 500,
    fontSize: "12.5px",
    textDecoration: "none",
    whiteSpace: "nowrap",
    borderBottomWidth: "2px",
    borderBottomStyle: "solid",
    borderBottomColor: {
      default: "transparent",
      ":hover": tokens.borderStrong,
    },
  },
  repoTabActive: {
    color: tokens.text,
    fontWeight: 600,
    borderBottomColor: {
      default: tokens.accent,
      ":hover": tokens.accent,
    },
  },
  breadcrumbs: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "6px",
    fontSize: tokens.textSm,
    color: tokens.textMuted,
    marginBottom: tokens.space3,
  },
  breadcrumbSep: {
    color: tokens.textFaint,
  },
  footer: {
    maxWidth: "1320px",
    width: {
      default: "calc(100% - 40px)",
      "@media (max-width: 640px)": "calc(100% - 32px)",
    },
    marginTop: tokens.space6,
    marginBottom: tokens.space5,
    marginLeft: "auto",
    marginRight: "auto",
    paddingTop: tokens.space3,
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: tokens.border,
    color: tokens.textMuted,
    fontSize: "11.5px",
    display: "flex",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: tokens.space2,
  },

  // ── Workspace bar extras ───────────────────────────────────────
  navLink: {
    display: "inline-flex",
    alignItems: "center",
    paddingTop: "4px",
    paddingBottom: "4px",
    paddingLeft: "10px",
    paddingRight: "10px",
    borderRadius: tokens.radiusPill,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "transparent",
    backgroundColor: {
      default: "transparent",
      ":hover": tokens.hover,
    },
    color: {
      default: tokens.textMuted,
      ":hover": tokens.text,
    },
    fontFamily: "inherit",
    fontSize: tokens.textSm,
    fontWeight: 500,
    lineHeight: 1.5,
    textDecoration: "none",
    cursor: "pointer",
  },
  navUser: {
    color: tokens.text,
    fontFamily: tokens.fontMono,
    fontWeight: 600,
    fontSize: tokens.textSm,
  },

  // ── Page header & sections ─────────────────────────────────────
  pageHead: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: tokens.space3,
    marginTop: tokens.space1,
    marginBottom: tokens.space4,
  },
  pageHeadMain: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space2,
    minWidth: 0,
  },
  pageTitle: {
    margin: 0,
    fontSize: {
      default: tokens.textXl,
      "@media (max-width: 640px)": "16px",
    },
    fontWeight: 600,
    letterSpacing: "-0.01em",
    lineHeight: 1.3,
  },
  pageTitleNumber: {
    color: tokens.textFaint,
    fontWeight: 500,
  },
  sectionTitle: {
    marginTop: tokens.space5,
    marginBottom: tokens.space2,
    fontSize: tokens.textBase,
    fontWeight: 600,
    color: tokens.text,
  },
  sectionCount: {
    color: tokens.textMuted,
    fontWeight: 500,
    marginLeft: "6px",
  },
  pageToolbar: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: "10px",
    marginBottom: tokens.space3,
  },

  // ── Layout helpers ─────────────────────────────────────────────
  stack: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.gutter,
  },
  stackLg: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.space5,
  },
  grid2: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
    gap: tokens.space3,
  },
  gridMainSide: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 2fr) minmax(0, 1fr)",
      "@media (max-width: 900px)": "minmax(0, 1fr)",
    },
    gap: tokens.space3,
    alignItems: "start",
  },
  inlineRow: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "6px",
  },
  spread: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.space3,
  },
  grow: {
    flex: 1,
    minWidth: 0,
  },

  // ── Text ───────────────────────────────────────────────────────
  muted: {
    color: tokens.textMuted,
  },
  faint: {
    color: tokens.textFaint,
  },
  mono: {
    fontFamily: tokens.fontMono,
    fontSize: tokens.textSm,
  },
  strong: {
    fontWeight: 600,
    color: tokens.text,
  },
  small: {
    fontSize: tokens.textSm,
  },
  textLink: {
    color: {
      default: tokens.accent,
      ":hover": tokens.accentHover,
    },
    textDecoration: "none",
  },
  quietLink: {
    color: {
      default: tokens.text,
      ":hover": tokens.accent,
    },
    fontWeight: 500,
    textDecoration: "none",
  },

  // ── Selector pills (branch / state filters) ────────────────────
  pillLink: {
    display: "inline-flex",
    alignItems: "center",
    paddingTop: "3px",
    paddingBottom: "3px",
    paddingLeft: "9px",
    paddingRight: "9px",
    borderRadius: tokens.radiusSm,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: {
      default: tokens.border,
      ":hover": tokens.borderStrong,
    },
    backgroundColor: tokens.elevated,
    color: {
      default: tokens.textMuted,
      ":hover": tokens.text,
    },
    fontSize: tokens.textSm,
    fontWeight: 500,
    lineHeight: 1.5,
    textDecoration: "none",
    whiteSpace: "nowrap",
  },
  pillLinkMono: {
    fontFamily: tokens.fontMono,
    fontSize: "11.5px",
  },
  pillLinkActive: {
    borderColor: {
      default: tokens.accent,
      ":hover": tokens.accent,
    },
    backgroundColor: tokens.accentSubtle,
    color: {
      default: tokens.accent,
      ":hover": tokens.accent,
    },
    fontWeight: 600,
  },
  pillLabel: {
    color: tokens.textMuted,
    fontSize: tokens.textSm,
    marginRight: "2px",
  },

  // ── Lists ──────────────────────────────────────────────────────
  list: {
    listStyle: "none",
    margin: 0,
    padding: 0,
  },
  listItem: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: tokens.space3,
    paddingTop: "10px",
    paddingBottom: "10px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    borderBottomWidth: {
      default: "1px",
      ":last-child": 0,
    },
    borderBottomStyle: "solid",
    borderBottomColor: tokens.border,
    backgroundColor: {
      default: "transparent",
      ":hover": tokens.hover,
    },
  },
  // Grows to fill the row; trailing actions wrap underneath once it drops below 240px.
  listItemMain: {
    display: "flex",
    flexDirection: "column",
    gap: "3px",
    minWidth: 0,
    flex: "1 1 240px",
  },
  listItemMeta: {
    color: tokens.textMuted,
    fontSize: tokens.textSm,
  },
  rowLinks: {
    display: "inline-flex",
    alignItems: "center",
    gap: tokens.space3,
    flexShrink: 0,
    fontSize: tokens.textSm,
    whiteSpace: "nowrap",
  },
  rowLink: {
    color: {
      default: tokens.textMuted,
      ":hover": tokens.text,
    },
    textDecoration: "none",
  },
  emptyState: {
    paddingTop: "28px",
    paddingBottom: "28px",
    paddingLeft: tokens.space4,
    paddingRight: tokens.space4,
    textAlign: "center",
    color: tokens.textMuted,
  },

  // ── Tables ─────────────────────────────────────────────────────
  table: {
    width: "100%",
    borderCollapse: "collapse",
  },
  th: {
    paddingTop: "7px",
    paddingBottom: "7px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    textAlign: "left",
    fontSize: tokens.textXs,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
    color: tokens.textMuted,
    fontWeight: 600,
    backgroundColor: tokens.card,
    borderBottomWidth: "1px",
    borderBottomStyle: "solid",
    borderBottomColor: tokens.border,
  },
  tr: {
    borderTopWidth: "1px",
    borderTopStyle: "solid",
    borderTopColor: tokens.border,
    backgroundColor: {
      default: "transparent",
      ":hover": tokens.hover,
    },
  },
  td: {
    paddingTop: "7px",
    paddingBottom: "7px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    textAlign: "left",
  },
  colMeta: {
    width: "1%",
    whiteSpace: "nowrap",
    paddingLeft: tokens.space6,
  },

  // ── Code viewer ────────────────────────────────────────────────
  codeScroll: {
    overflowX: "auto",
  },
  codeTable: {
    width: "100%",
    borderCollapse: "collapse",
    fontFamily: tokens.fontMono,
    fontSize: tokens.textMono,
    lineHeight: 1.55,
    backgroundColor: tokens.codeBg,
  },
  codeLn: {
    width: "1%",
    minWidth: "44px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    textAlign: "right",
    verticalAlign: "top",
    color: tokens.textFaint,
    userSelect: "none",
    borderRightWidth: "1px",
    borderRightStyle: "solid",
    borderRightColor: tokens.border,
  },
  codeLnLink: {
    color: {
      default: "inherit",
      ":hover": tokens.text,
    },
    textDecoration: "none",
  },
  codeLine: {
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    verticalAlign: "top",
  },

  // ── Forms ──────────────────────────────────────────────────────
  formGroup: {
    marginBottom: tokens.space3,
  },
  formLabel: {
    display: "block",
    fontWeight: 600,
    marginBottom: tokens.space1,
    fontSize: tokens.textSm,
    color: tokens.textMuted,
  },
  formHint: {
    marginTop: tokens.space1,
    fontSize: tokens.textXs,
    color: tokens.textFaint,
  },
  formInput: {
    width: "100%",
    paddingTop: "6px",
    paddingBottom: "6px",
    paddingLeft: "10px",
    paddingRight: "10px",
    borderRadius: tokens.radiusSm,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: {
      default: tokens.border,
      ":hover": tokens.borderStrong,
      ":focus": tokens.accent,
    },
    boxShadow: {
      default: "none",
      ":focus": `0 0 0 3px ${tokens.accentSubtle}`,
    },
    outline: "none",
    backgroundColor: tokens.canvas,
    color: tokens.text,
    fontFamily: tokens.fontSans,
    fontSize: "12.5px",
    lineHeight: 1.5,
  },
  formTextarea: {
    resize: "vertical",
    minHeight: "96px",
  },
  formMono: {
    fontFamily: tokens.fontMono,
    tabSize: 2,
  },
  formCheckbox: {
    display: "inline-flex",
    alignItems: "center",
    gap: tokens.space2,
    fontSize: tokens.textBase,
    color: tokens.text,
  },
  formActions: {
    display: "flex",
    alignItems: "center",
    gap: tokens.space2,
    marginTop: tokens.space3,
  },
  formError: {
    paddingTop: "9px",
    paddingBottom: "9px",
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    borderRadius: tokens.radiusSm,
    backgroundColor: tokens.roseSubtle,
    color: tokens.rose,
    marginBottom: tokens.space3,
    fontSize: "12.5px",
  },
  inlineForm: {
    display: "inline-flex",
    alignItems: "center",
    margin: 0,
  },
  narrow: {
    maxWidth: "720px",
  },
  authCard: {
    maxWidth: "400px",
    marginTop: tokens.space6,
    marginLeft: "auto",
    marginRight: "auto",
    width: "100%",
  },

  // ── Merge / callout rows ───────────────────────────────────────
  callout: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.space3,
    margin: 0,
  },
  calloutTitle: {
    fontWeight: 600,
  },

  // ── Prose container (descendant rules live in the global layer) ─
  prose: {
    lineHeight: 1.6,
    overflowWrap: "anywhere",
  },

  // ── Logs ───────────────────────────────────────────────────────
  logTerminal: {
    backgroundColor: tokens.codeBg,
    color: tokens.text,
    fontFamily: tokens.fontMono,
    fontSize: tokens.textSm,
    lineHeight: 1.6,
    paddingTop: tokens.space3,
    paddingBottom: tokens.space3,
    paddingLeft: tokens.space3,
    paddingRight: tokens.space3,
    overflowX: "auto",
    margin: 0,
  },
  logLine: {
    display: "flex",
    gap: tokens.space3,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  logTime: {
    color: tokens.textFaint,
    userSelect: "none",
    flexShrink: 0,
  },
  logScope: {
    color: tokens.textMuted,
    flexShrink: 0,
    display: {
      default: "inline",
      "@media (max-width: 640px)": "none",
    },
  },
  logStderr: {
    color: tokens.rose,
  },
  logSystem: {
    color: tokens.accent,
  },

  // ── Responsive visibility ──────────────────────────────────────
  /** For inline-flex controls (nav links, tabs, toggles) that drop off on phones. */
  mobileHidden: {
    display: {
      default: "inline-flex",
      "@media (max-width: 640px)": "none",
    },
  },
  /** For table cells that drop off on phones. */
  cellMobileHidden: {
    display: {
      default: "table-cell",
      "@media (max-width: 640px)": "none",
    },
  },

  // ── Design-system zoo ──────────────────────────────────────────
  zooContainer: {
    maxWidth: "1360px",
    width: "100%",
    marginLeft: "auto",
    marginRight: "auto",
    paddingTop: tokens.space4,
    paddingBottom: "48px",
    paddingLeft: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
    paddingRight: {
      default: tokens.space5,
      "@media (max-width: 640px)": tokens.space4,
    },
    display: "flex",
    flexDirection: "column",
    gap: tokens.space5,
  },
  zooHero: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: tokens.space4,
    paddingTop: tokens.space4,
    paddingBottom: tokens.space4,
    paddingLeft: tokens.space5,
    paddingRight: tokens.space5,
    backgroundColor: tokens.panel,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.border,
    borderRadius: tokens.radiusMd,
  },
  zooHeroTitle: {
    margin: 0,
    fontSize: "16px",
    fontWeight: 600,
    letterSpacing: "-0.01em",
  },
  zooHeroSub: {
    marginTop: tokens.space1,
    marginBottom: 0,
    fontSize: "12.5px",
    color: tokens.textMuted,
  },
  zooSectionHead: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: "10px",
  },
  zooSectionTitle: {
    margin: 0,
    fontSize: tokens.textSm,
    fontWeight: 600,
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    color: tokens.textMuted,
  },
  zooSwatchGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))",
    gap: tokens.space2,
  },
  zooSwatch: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    paddingTop: tokens.space2,
    paddingBottom: tokens.space2,
    paddingLeft: "10px",
    paddingRight: "10px",
    backgroundColor: tokens.card,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.border,
    borderRadius: tokens.radiusSm,
  },
  zooSwatchChip: {
    width: "24px",
    height: "24px",
    borderRadius: "5px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.borderStrong,
    flexShrink: 0,
  },
  zooSwatchName: {
    fontSize: tokens.textSm,
    fontWeight: 500,
  },
  zooSwatchHex: {
    fontFamily: tokens.fontMono,
    fontSize: tokens.textXs,
    color: tokens.textFaint,
  },
  zooGrid2: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(2, minmax(0, 1fr))",
      "@media (max-width: 900px)": "minmax(0, 1fr)",
    },
    gap: tokens.space3,
  },
  zooRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
  },
  zooCol: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  zooMonoSample: {
    fontFamily: tokens.fontMono,
    fontSize: tokens.textMono,
    color: tokens.text,
  },
  zooInputWidth: {
    width: "auto",
    minWidth: "210px",
  },
});
