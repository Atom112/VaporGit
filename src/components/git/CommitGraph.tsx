import { Component, createEffect, createMemo, createSignal, Show, For, onCleanup, onMount } from 'solid-js';
import { Portal } from 'solid-js/web';
import { tt } from '../../i18n';
import { describeError } from '../../lib/gitErrorDesc';
import type { GraphNode, CommitGraphData } from '../../lib/types';
import { revertCommit, createTag, deleteRemoteBranch as deleteRemoteBranchCmd, getRemotes, resetToCommit } from '../../lib/tauriCommands';
import { addToast } from '../../stores/toastStore';

const COLORS = [
  '#22d3ee', '#a78bfa', '#f472b6', '#34d399', '#fbbf24', '#f87171',
  '#818cf8', '#2dd4bf', '#fb923c', '#e879f9', '#38bdf8', '#a3e635',
];

const H_SPACE = 28;
const V_SPACE = 52;
const NODE_R = 5;
const CORNER_R = 10;
const MARGIN_LEFT = 24;
const MARGIN_TOP = 40;
const GRAPH_RIGHT_PAD = 10;
const DASH_LEN = 20;
const INFO_GAP = 6;
const INFO_HEIGHT = 42;

interface CommitGraphProps {
  graphData: CommitGraphData;
  selectedNodeId?: string;
  onSelectNode: (nodeId: string) => void;
  repoPath?: string;
  onCheckout?: (commitId: string) => void;
  onCreateBranch?: (commitId: string) => void;
  onCherryPick?: (commitId: string) => void;
  onCreatePullRequest?: (commitId: string) => void;
  onCheckoutBranch?: (branchName: string) => void;
  onDeleteBranch?: (branchName: string) => void;
  onReset?: (commitId: string) => void;
}

const CommitGraph: Component<CommitGraphProps> = (props) => {
  let canvasRef: HTMLCanvasElement | undefined;
  let scrollRef: HTMLDivElement | undefined;

  const [hoveredNodeId, setHoveredNodeId] = createSignal<string | null>(null);
  const [hoverProgress, setHoverProgress] = createSignal(0);
  // Visible viewport of the scroll container. The canvas is sized to this
  // viewport (never to the full graph) so large graphs cannot exceed the
  // browser's maximum canvas dimensions.
  const [viewport, setViewport] = createSignal({ width: 0, height: 0, scrollLeft: 0, scrollTop: 0 });

  const syncViewport = () => {
    if (!scrollRef) return;
    setViewport({
      width: scrollRef.clientWidth,
      height: scrollRef.clientHeight,
      scrollLeft: scrollRef.scrollLeft,
      scrollTop: scrollRef.scrollTop,
    });
  };

  onMount(() => {
    syncViewport();
    if (!scrollRef) return;
    const ro = new ResizeObserver(syncViewport);
    ro.observe(scrollRef);
    onCleanup(() => ro.disconnect());
  });

  // Context menu state with animation phase
  const [ctxMenu, setCtxMenu] = createSignal<{
    x: number;
    y: number;
    node: GraphNode;
    phase: 'enter' | 'exit';
  } | null>(null);


  function animateHover(targetProgress: number) {
    setHoverProgress(targetProgress);
    if (targetProgress === 0) setHoveredNodeId(null);
  }

  const nodeById = createMemo(() => {
    const map = new Map<string, GraphNode>();
    for (const node of props.graphData.nodes) map.set(node.id, node);
    return map;
  });

  // Commits with more than one outgoing parent edge (merge commits).
  const mergeFrom = createMemo(() => {
    const counts = new Map<string, number>();
    for (const edge of props.graphData.edges) {
      counts.set(edge.from, (counts.get(edge.from) ?? 0) + 1);
    }
    const set = new Set<string>();
    for (const [id, count] of counts) {
      if (count > 1) set.add(id);
    }
    return set;
  });

  const maxLane = createMemo(() => {
    let max = 0;
    for (const n of props.graphData.nodes) {
      if (n.lane > max) max = n.lane;
    }
    return max;
  });

  const graphWidth = () => (maxLane() + 1) * H_SPACE + MARGIN_LEFT + GRAPH_RIGHT_PAD;
  const canvasWidth = () => graphWidth() + DASH_LEN + INFO_GAP;
  const totalHeight = () => props.graphData.nodes.length * V_SPACE + MARGIN_TOP * 2;

  // Infer branch names for commits without explicit labels by walking the
  // graph from newest → oldest, propagating along same-lane parent chains.
  const inferredLabels = createMemo(() => {
    // Build children lookup: parent ID → child nodes
    const childrenOf = new Map<string, GraphNode[]>();
    const byId = nodeById();
    for (const edge of props.graphData.edges) {
      const child = byId.get(edge.from);
      if (!child) continue;
      const arr = childrenOf.get(edge.to);
      if (arr) arr.push(child);
      else childrenOf.set(edge.to, [child]);
    }

    const sorted = [...props.graphData.nodes].sort((a, b) => a.row - b.row);
    const result = new Map<string, string[]>();

    for (const node of sorted) {
      if (node.branchLabels.length > 0) {
        result.set(node.id, [...node.branchLabels]);
      } else {
        const children = childrenOf.get(node.id);
        if (!children || children.length === 0) continue;
        // Prefer same-lane child (main lineage), fall back to any child
        const source = children.find((c) => c.lane === node.lane) || children[0];
        const labels = result.get(source.id);
        if (labels && labels.length > 0) {
          result.set(node.id, [labels[0]]);
        }
      }
    }

    return result;
  });

  function nodePos(node: GraphNode) {
    return {
      x: node.lane * H_SPACE + MARGIN_LEFT,
      y: node.row * V_SPACE + MARGIN_TOP,
    };
  }

  function hitTestNode(mx: number, my: number): GraphNode | null {
    if (!scrollRef) return null;
    const rect = scrollRef.getBoundingClientRect();
    const px = mx - rect.left + scrollRef.scrollLeft;
    const py = my - rect.top + scrollRef.scrollTop;
    for (let i = props.graphData.nodes.length - 1; i >= 0; i--) {
      const node = props.graphData.nodes[i];
      const pos = nodePos(node);
      const dx = px - pos.x;
      const dy = py - pos.y;
      if (dx * dx + dy * dy < (NODE_R + 6) * (NODE_R + 6)) return node;
    }
    return null;
  }

  function drawEdges(ctx: CanvasRenderingContext2D, minRow: number, maxRow: number) {
    const byId = nodeById();
    const merges = mergeFrom();

    for (const edge of props.graphData.edges) {
      const fromNode = byId.get(edge.from);
      const toNode = byId.get(edge.to);
      if (!fromNode || !toNode) continue;
      // Skip edges completely outside the visible row window.
      const loRow = Math.min(fromNode.row, toNode.row);
      const hiRow = Math.max(fromNode.row, toNode.row);
      if (hiRow < minRow || loRow > maxRow) continue;

      const from = nodePos(fromNode); // child (newer commit)
      const to = nodePos(toNode);     // parent (older commit)

      // GitKraken colour rule: merge edges take the colour of the
      // *destination* lane (the branch being merged into); regular edges
      // take the colour of the *source* lane.
      const colorLane = merges.has(edge.from) ? toNode.lane : fromNode.lane;
      const color = COLORS[colorLane % COLORS.length];

      ctx.beginPath();
      if (fromNode.lane === toNode.lane) {
        // Same-lane: straight vertical line
        ctx.moveTo(from.x, from.y + NODE_R);
        ctx.lineTo(to.x, to.y - NODE_R);
      } else if (merges.has(edge.from)) {
        // Merge edge (child has multiple parents, this is the extra parent):
        // draw in reverse — from parent (below) toward child (above).
        // vertical in parent's lane up to child's row, then rounded corner,
        // then horizontal into child's lane.
        const dir = from.x < to.x ? 1 : -1;
        const cornerY = from.y; // horizontal segment sits at child's row height
        ctx.moveTo(to.x, to.y - NODE_R);
        ctx.lineTo(to.x, cornerY + CORNER_R);
        ctx.quadraticCurveTo(to.x, cornerY, to.x - dir * CORNER_R, cornerY);
        ctx.lineTo(from.x + dir * NODE_R, cornerY);
      } else {
        // Branch/fork edge (child has one parent, different lane):
        // draw from PARENT (fork point) — horizontal to child's lane,
        // then rounded corner, then vertical to child.
        // The horizontal sits at the parent's row height (the fork point),
        // matching GitKraken's branch rendering.
        const dir = from.x < to.x ? 1 : -1;
        const startY = to.y;
        ctx.moveTo(to.x, startY);
        ctx.lineTo(from.x + dir * CORNER_R, startY);
        ctx.quadraticCurveTo(from.x, startY, from.x, startY - CORNER_R);
        ctx.lineTo(from.x, from.y + NODE_R);
      }
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.globalAlpha = 1.0;
    }
  }

  function drawDashedLines(ctx: CanvasRenderingContext2D, minRow: number, maxRow: number) {
    const dashEnd = canvasWidth() - 2;
    for (const node of props.graphData.nodes) {
      if (node.row < minRow || node.row > maxRow) continue;
      const pos = nodePos(node);
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      ctx.moveTo(pos.x + NODE_R + 4, pos.y);
      ctx.lineTo(dashEnd, pos.y);
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function drawBaseNodes(ctx: CanvasRenderingContext2D, minRow: number, maxRow: number) {
    for (const node of props.graphData.nodes) {
      if (node.row < minRow || node.row > maxRow) continue;
      const pos = nodePos(node);
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, NODE_R, 0, Math.PI * 2);
      ctx.fillStyle = COLORS[node.color % COLORS.length];
      ctx.fill();
    }
  }

  /** Draw a fixed golden ring around the HEAD commit node */
  function drawHeadNode(ctx: CanvasRenderingContext2D) {
    for (const node of props.graphData.nodes) {
      if (!node.isHead) continue;
      const pos = nodePos(node);
      // Outer ring
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, NODE_R + 5, 0, Math.PI * 2);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.7;
      ctx.stroke();
      // Outer glow
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, NODE_R + 9, 0, Math.PI * 2);
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = 0.25;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  function drawNodeOverlay(ctx: CanvasRenderingContext2D) {
    for (const node of props.graphData.nodes) {
      const isSelected = node.id === props.selectedNodeId;
      const isHovered = node.id === hoveredNodeId();
      if (!isSelected && !isHovered) continue;

      const pos = nodePos(node);
      const color = COLORS[node.color % COLORS.length];
      const radius = isSelected ? NODE_R + 3 : NODE_R + hoverProgress() * 3;

      ctx.beginPath();
      ctx.arc(pos.x, pos.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = isSelected ? 2 : 1.5;
      ctx.globalAlpha = isSelected ? 1 : 0.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  function draw() {
    const canvas = canvasRef;
    const scroller = scrollRef;
    if (!canvas || !scroller) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const vp = viewport();
    if (vp.width <= 0 || vp.height <= 0) return;

    // Size the backing store to the visible viewport, never the full graph.
    // A 2000-commit graph is ~104k px tall; a full-size canvas exceeds the
    // browser's maximum canvas dimensions and renders as a broken image.
    const width = Math.min(canvasWidth(), vp.width);
    const height = Math.min(totalHeight(), vp.height);
    if (width <= 0 || height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const cssWidth = `${width}px`;
    const cssHeight = `${height}px`;
    if (canvas.style.width !== cssWidth) canvas.style.width = cssWidth;
    if (canvas.style.height !== cssHeight) canvas.style.height = cssHeight;

    // Content coordinates at the canvas' top-left corner. The canvas is
    // sticky inside the scroll container, so derive the offset from the
    // live rects (covers both sticky and edge-clamped positions).
    const scrollerRect = scroller.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    const originX = scroller.scrollLeft + (canvasRect.left - scrollerRect.left);
    const originY = scroller.scrollTop + (canvasRect.top - scrollerRect.top);

    // Only draw rows intersecting the visible window (plus a small buffer).
    const lastIndex = props.graphData.nodes.length - 1;
    const firstRow = Math.max(0, Math.floor((originY - MARGIN_TOP) / V_SPACE) - 2);
    const lastRow = Math.min(lastIndex, Math.ceil((originY + height - MARGIN_TOP) / V_SPACE) + 2);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(-originX, -originY);

    drawEdges(ctx, firstRow, lastRow);
    drawDashedLines(ctx, firstRow, lastRow);
    drawBaseNodes(ctx, firstRow, lastRow);
    drawHeadNode(ctx);  // HEAD ring/glow
    drawNodeOverlay(ctx); // selected/hovered nodes

    ctx.restore();
  }

  createEffect(() => {
    viewport();
    hoveredNodeId();
    hoverProgress();
    draw();
  });

  const handleMouseMove = (e: MouseEvent) => {
    if (!canvasRef) return;
    const node = hitTestNode(e.clientX, e.clientY);
    if (node) {
      canvasRef.style.cursor = 'pointer';
      if (hoveredNodeId() !== node.id) {
        setHoveredNodeId(node.id);
        animateHover(1);
      }
    } else {
      canvasRef.style.cursor = 'default';
      if (hoveredNodeId() !== null) animateHover(0);
    }
  };

  const handleMouseLeave = () => {
    if (hoveredNodeId() !== null) animateHover(0);
  };

  const handleCanvasClick = (e: MouseEvent) => {
    const node = hitTestNode(e.clientX, e.clientY);
    if (node) props.onSelectNode(node.id);
    closeContextMenu();
  };

  // ── Context menu handlers ──
  const handleCanvasContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const node = hitTestNode(e.clientX, e.clientY);
    if (node) {
      setCtxMenu({ x: e.clientX, y: e.clientY, node, phase: 'enter' });
    }
  };

  const handleInfoContextMenu = (e: MouseEvent, node: GraphNode) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY, node, phase: 'enter' });
  };

  const closeContextMenu = () => {
    const menu = ctxMenu();
    if (!menu || menu.phase === 'exit') return;
    setCtxMenu({ ...menu, phase: 'exit' });
    setTimeout(() => setCtxMenu(null), 120);
  };

  const handleContextCheckout = () => {
    const menu = ctxMenu();
    if (!menu) return;
    props.onCheckout?.(menu.node.id);
    closeContextMenu();
  };

  const handleContextCreateBranch = () => {
    const menu = ctxMenu();
    if (!menu) return;
    props.onCreateBranch?.(menu.node.id);
    closeContextMenu();
  };

  const handleContextCherryPick = () => {
    const menu = ctxMenu();
    if (!menu) return;
    props.onCherryPick?.(menu.node.id);
    closeContextMenu();
  };

  const handleContextCopySha = async () => {
    const menu = ctxMenu();
    if (!menu) return;
    try {
      await navigator.clipboard.writeText(menu.node.id);
    } catch {
      // Fallback for older browsers
      const ta = document.createElement('textarea');
      ta.value = menu.node.id;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    closeContextMenu();
  };

  const handleContextCreatePullRequest = () => {
    const menu = ctxMenu();
    if (!menu) return;
    props.onCreatePullRequest?.(menu.node.id);
    closeContextMenu();
  };

  /** Get effective branch labels for the context menu target node,
   *  falling back to inferred labels when the node has no direct labels. */
  function getMenuBranchLabels(): string[] {
    const menu = ctxMenu();
    if (!menu) return [];
    if (menu.node.branchLabels.length > 0) return menu.node.branchLabels;
    const inferred = inferredLabels().get(menu.node.id);
    return inferred || [];
  }

  const handleContextCheckoutBranch = () => {
    const branchLabels = getMenuBranchLabels();
    if (branchLabels.length === 0) return;
    props.onCheckoutBranch?.(branchLabels[0]);
    closeContextMenu();
  };

  const handleContextDeleteBranch = () => {
    const branchLabels = getMenuBranchLabels();
    if (branchLabels.length === 0) return;
    closeContextMenu();
    // Open delete branch dialog with the first branch label
    const branchName = branchLabels[0];
    if (branchName) {
      setDeleteBranchTarget(branchName);
      setDeleteBranchPhase('enter');
      setDeleteScope('both');
      setDeleteLoading(false);
      setDeleteError(null);
    }
  };

  const closeDeleteBranchDialog = () => {
    if (deleteBranchPhase() === 'exit') return;
    setDeleteBranchPhase('exit');
    setTimeout(() => {
      setDeleteBranchPhase(null);
      setDeleteBranchTarget(null);
      setDeleteError(null);
    }, 120);
  };

  const handleDeleteBranchConfirm = async () => {
    const branch = deleteBranchTarget();
    if (!branch || !props.repoPath) return;
    setDeleteLoading(true);
    setDeleteError(null);
    try {
      const scope = deleteScope();
      if (scope === 'local' || scope === 'both') {
        await props.onDeleteBranch?.(branch);
      }
      if (scope === 'remote' || scope === 'both') {
        // Delete remote branch via the remote command
        const remotes = await getRemotes(props.repoPath);
        if (remotes.length > 0) {
          await deleteRemoteBranchCmd(props.repoPath, remotes[0].name, branch);
        }
      }
      closeDeleteBranchDialog();
    } catch (e) {
      setDeleteError(describeError(e));
    } finally {
      setDeleteLoading(false);
    }
  };

  // ── Delete branch dialog state ──
  const [deleteBranchPhase, setDeleteBranchPhase] = createSignal<'enter' | 'exit' | null>(null);
  const [deleteBranchTarget, setDeleteBranchTarget] = createSignal<string | null>(null);
  const [deleteScope, setDeleteScope] = createSignal<'local' | 'remote' | 'both'>('both');
  const [deleteLoading, setDeleteLoading] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);

  // ── Revert dialog ──
  const [showRevert, setShowRevert] = createSignal<'enter' | 'exit' | null>(null);
  const [revertLoading, setRevertLoading] = createSignal(false);
  const [revertError, setRevertError] = createSignal<string | null>(null);
  let revertTargetId = '';

  const openRevertDialog = () => {
    const menu = ctxMenu();
    if (!menu) return;
    revertTargetId = menu.node.id;
    closeContextMenu();
    setRevertLoading(false);
    setRevertError(null);
    setShowRevert('enter');
  };

  const closeRevertDialog = () => {
    const s = showRevert();
    if (!s || s === 'exit') return;
    setShowRevert('exit');
    setTimeout(() => {
      setShowRevert(null);
      setRevertError(null);
    }, 120);
  };

  const handleRevert = async () => {
    if (!props.repoPath) return;
    setRevertLoading(true);
    setRevertError(null);
    try {
      const result = await revertCommit(props.repoPath, revertTargetId);
      addToast(result, 'success');
      closeRevertDialog();
    } catch (e) {
      setRevertError(describeError(e));
    } finally {
      setRevertLoading(false);
    }
  };

  // ── Reset dialog ──
  const [showReset, setShowReset] = createSignal<'enter' | 'exit' | null>(null);
  const [resetLoading, setResetLoading] = createSignal(false);
  const [resetError, setResetError] = createSignal<string | null>(null);
  let resetTargetId = '';

  const openResetDialog = () => {
    const menu = ctxMenu();
    if (!menu) return;
    resetTargetId = menu.node.id;
    closeContextMenu();
    setResetLoading(false);
    setResetError(null);
    setShowReset('enter');
  };

  const closeResetDialog = () => {
    const s = showReset();
    if (!s || s === 'exit') return;
    setShowReset('exit');
    setTimeout(() => {
      setShowReset(null);
      setResetError(null);
    }, 120);
  };

  const handleReset = async () => {
    if (!props.repoPath) return;
    setResetLoading(true);
    setResetError(null);
    try {
      const result = await resetToCommit(props.repoPath, resetTargetId);
      addToast(result, 'success');
      closeResetDialog();
      // Notify parent to refresh graph (HEAD has changed)
      props.onReset?.(resetTargetId);
    } catch (e) {
      setResetError(describeError(e));
    } finally {
      setResetLoading(false);
    }
  };

  // ── Tag dialog ──
  const [showTag, setShowTag] = createSignal<'enter' | 'exit' | null>(null);
  const [tagName, setTagName] = createSignal('');
  const [tagLoading, setTagLoading] = createSignal(false);
  const [tagError, setTagError] = createSignal<string | null>(null);
  let tagTargetId = '';

  const openTagDialog = () => {
    const menu = ctxMenu();
    if (!menu) return;
    tagTargetId = menu.node.id;
    closeContextMenu();
    setTagName('');
    setTagLoading(false);
    setTagError(null);
    setShowTag('enter');
  };

  const closeTagDialog = () => {
    const s = showTag();
    if (!s || s === 'exit') return;
    setShowTag('exit');
    setTimeout(() => {
      setShowTag(null);
      setTagError(null);
    }, 120);
  };

  const handleCreateTag = async () => {
    if (!props.repoPath) return;
    const name = tagName().trim();
    if (!name) return;
    setTagLoading(true);
    setTagError(null);
    try {
      const result = await createTag(props.repoPath, tagTargetId, name);
      addToast(result, 'success');
      closeTagDialog();
    } catch (e) {
      setTagError(describeError(e));
    } finally {
      setTagLoading(false);
    }
  };

  // Close context menu on Escape
  createEffect(() => {
    if (!ctxMenu()) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeContextMenu();
    };
    document.addEventListener('keydown', handler);
    onCleanup(() => document.removeEventListener('keydown', handler));
  });

  return (
    <>
    <div
      ref={(el) => { scrollRef = el; }}
      class="relative h-full overflow-auto"
      onScroll={syncViewport}
    >
      <div class="flex items-start" style="min-width: 100%;">
        {/* Spacer reserving the full graph size; the canvas itself is
            viewport-sized and sticky so it always covers the visible area. */}
        <div
          class="relative shrink-0"
          style={{ width: `${canvasWidth()}px`, height: `${totalHeight()}px` }}
        >
          <canvas
            ref={(el) => { canvasRef = el; }}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeave}
            onClick={handleCanvasClick}
            onContextMenu={handleCanvasContextMenu}
            class="sticky top-0 left-0 block"
          />
        </div>

        {/* Info blocks as HTML elements with CSS transitions */}
        <div
          class="relative"
          style={{
            flex: 1,
            'min-width': '280px',
            height: `${totalHeight()}px`,
          }}
        >
          <For each={props.graphData.nodes}>
            {(node) => {
              const y = node.row * V_SPACE + MARGIN_TOP;
              const isSelected = node.id === props.selectedNodeId;
              const color = COLORS[node.color % COLORS.length];
              const dt = new Date(node.timestamp * 1000);
              const dtStr = dt.toLocaleDateString() + ' ' + dt.toLocaleTimeString();
              const author =
                node.author.length > 24 ? node.author.slice(0, 24) + '…' : node.author;
              const branchLabels = inferredLabels().get(node.id) || [];
              const tagLabels = node.tagLabels ?? [];

              return (
                <div
                  class="rounded-lg cursor-pointer transition-all duration-300"
                  style={{
                    position: 'absolute',
                    top: `${y - INFO_HEIGHT / 2}px`,
                    left: '4px',
                    right: '4px',
                    height: `${INFO_HEIGHT}px`,
                    padding: '4px 10px',
                    display: 'flex',
                    'flex-direction': 'column',
                    'justify-content': 'center',
                    overflow: 'hidden',
                    'background-color': isSelected
                      ? `${color}1a`
                      : node.isHead
                        ? 'rgba(251,191,36,0.08)'
                        : 'rgba(255,255,255,0.035)',
                    border: isSelected
                      ? `1px solid ${color}66`
                      : node.isHead
                        ? '1px solid rgba(251,191,36,0.35)'
                        : '1px solid rgba(255,255,255,0.06)',
                  }}
                  onMouseEnter={(e) => {
                    if (!isSelected && !node.isHead) {
                      e.currentTarget.style.backgroundColor = `${color}0d`;
                      e.currentTarget.style.borderColor = `${color}33`;
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!isSelected && !node.isHead) {
                      e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.035)';
                      e.currentTarget.style.borderColor = 'rgba(255,255,255,0.06)';
                    }
                  }}
                  onClick={() => props.onSelectNode(node.id)}
                  onContextMenu={(e) => handleInfoContextMenu(e, node)}
                >
                  <div class="flex items-center gap-1.5 min-w-0">
                    <Show when={node.isHead}>
                      <span class="text-[10px] font-bold text-amber-300 bg-amber-500/20 px-1.5 py-0.5 rounded shrink-0">
                        HEAD
                      </span>
                    </Show>
                    <div
                      class="text-xs font-semibold truncate"
                      style={{ color: isSelected ? color : 'rgba(255,255,255,0.85)' }}
                    >
                      {node.message}
                    </div>
                    <Show when={tagLabels.length > 0 || branchLabels.length > 0}>
                      <div class="flex items-center gap-1 ml-auto shrink-0 overflow-hidden">
                        <For each={tagLabels}>
                          {(label) => (
                            <span
                              class="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap"
                              style={{ color: '#fbbf24', 'background-color': 'rgba(251,191,36,0.15)' }}
                            >
                              {label}
                            </span>
                          )}
                        </For>
                        <For each={branchLabels}>
                          {(label) => (
                            <span
                              class="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap"
                              style={{
                                color: color,
                                'background-color': `${color}20`,
                              }}
                            >
                              {label}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                  <div
                    class="text-[10px]"
                    style={{ color: isSelected ? color : 'rgba(255,255,255,0.35)' }}
                  >
                    {node.shortId} · {author} · {dtStr}
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </div>

    </div>

    <Portal>
      <Show when={ctxMenu()}>
        {(menu) => (
          <div
            class="fixed inset-0 z-50"
            onClick={closeContextMenu}
            onContextMenu={(e) => { e.preventDefault(); closeContextMenu(); }}
          >
            <div
              ref={(el) => {
                requestAnimationFrame(() => {
                  const rect = el.getBoundingClientRect();
                  const vw = window.innerWidth;
                  const vh = window.innerHeight;
                  let left = menu().x;
                  let top = menu().y;
                  if (left + rect.width > vw - 8) left = Math.max(8, vw - rect.width - 8);
                  if (top + rect.height > vh - 8) top = Math.max(8, vh - rect.height - 8);
                  el.style.left = `${left}px`;
                  el.style.top = `${top}px`;
                });
              }}
              class={`fixed min-w-56 py-1 rounded-xl bg-[#2a2a3e] border border-white/10 shadow-2xl text-sm overflow-hidden ${
                menu().phase === 'enter'
                  ? 'animate-context-menu-enter'
                  : 'animate-context-menu-exit'
              }`}
              style={{
                left: `${menu().x}px`,
                top: `${menu().y}px`,
              }}
            >
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={handleContextCheckout}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                {tt('commit.checkout')}
              </button>
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={handleContextCreateBranch}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                {tt('commit.createBranchFrom')}
              </button>
              <Show when={(() => {
                const labels = menu().node.branchLabels.length > 0
                  ? menu().node.branchLabels
                  : (inferredLabels().get(menu().node.id) || []);
                return labels.length > 0 ? labels[0] : false;
              })()}>
                {(branchName) => {
                  const c = COLORS[menu().node.color % COLORS.length];
                  return (
                  <>
                <button
                  class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                  onClick={handleContextCheckoutBranch}
                >
                  <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                  </svg>
                  <span class="truncate flex items-center gap-1.5">
                    {tt('commit.checkoutBranch')}
                    <span class="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap" style={{ color: c, 'background-color': `${c}20` }}>{branchName()}</span>
                  </span>
                </button>
                <button
                  class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                  onClick={handleContextDeleteBranch}
                >
                  <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                  <span class="truncate flex items-center gap-1.5">
                    {tt('commit.deleteBranch')}
                    <span class="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap" style={{ color: c, 'background-color': `${c}20` }}>{branchName()}</span>
                  </span>
                </button>
                  </>
                  );
                }}
              </Show>
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={handleContextCherryPick}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
                </svg>
                {tt('commit.cherryPick')}
              </button>
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={handleContextCreatePullRequest}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                {tt('commit.createPRFrom')}
              </button>
              <div class="border-t border-white/10 my-1" />
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={handleContextCopySha}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
                {tt('commit.copySHA')}
              </button>
              <div class="border-t border-white/10 my-1" />
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2"
                onClick={openTagDialog}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" />
                </svg>
                {tt('commit.createTag')}
              </button>
              <button
                class="w-full text-left px-3 py-1.5 hover:bg-white/10 transition-colors flex items-center gap-2 text-red-400"
                onClick={openRevertDialog}
              >
                <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                </svg>
                {tt('commit.revert')}
              </button>
              <Show when={!menu().node.isHead}>
                <button
                  class="w-full text-left px-3 py-1.5 hover:bg-amber-500/10 transition-colors flex items-center gap-2 text-amber-400"
                  onClick={openResetDialog}
                >
                  <svg class="w-3.5 h-3.5 shrink-0 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  {tt('commit.resetToThis')}
                </button>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </Portal>

    {/* ── Revert confirmation dialog ── */}
    <Show when={showRevert()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div class="w-96 rounded-xl bg-[#5a5a5e] border border-white/15 shadow-2xl animate-modal-enter">
          <div class="flex items-center justify-between px-4 py-3 border-b border-white/10">
            <h2 class="text-sm font-bold">{tt('commit.revert')}</h2>
            <button
              class="text-xs opacity-50 hover:text-red-400 transition-colors"
              onClick={closeRevertDialog}
            >
              {tt('common.close')}
            </button>
          </div>
          <div class="p-4 space-y-3">
            <p class="text-sm opacity-80">{tt('commit.revertConfirm')}</p>
            <Show when={revertError()}>
              <div class="p-2 rounded bg-red-500/20 border border-red-500/30 text-red-200 text-xs">
                {revertError()}
              </div>
            </Show>
            <div class="flex gap-2 justify-end">
              <button
                class="px-4 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-colors"
                onClick={closeRevertDialog}
              >
                {tt('common.cancel')}
              </button>
              <button
                class="px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 text-sm font-medium transition-colors"
                onClick={handleRevert}
                disabled={revertLoading()}
              >
                {revertLoading() ? tt('common.loading') : tt('commit.revert')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>

    {/* ── Reset confirmation dialog ── */}
    <Show when={showReset()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div class={`w-96 rounded-xl bg-[#5a5a5e] border border-white/15 shadow-2xl ${
          showReset() === 'enter' ? 'animate-modal-enter' : 'animate-modal-exit'
        }`}>
          <div class="flex items-center justify-between px-4 py-3 border-b border-white/10">
            <h2 class="text-sm font-bold text-amber-400">{tt('commit.resetToThis')}</h2>
            <button
              class="text-xs opacity-50 hover:text-red-400 transition-colors"
              onClick={closeResetDialog}
            >
              {tt('common.close')}
            </button>
          </div>
          <div class="p-4 space-y-3">
            <p class="text-sm opacity-80">{tt('commit.resetConfirm')}</p>
            <Show when={resetError()}>
              <div class="p-2 rounded bg-red-500/20 border border-red-500/30 text-red-200 text-xs">
                {resetError()}
              </div>
            </Show>
            <div class="flex gap-2 justify-end">
              <button
                class="px-4 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-colors"
                onClick={closeResetDialog}
                disabled={resetLoading()}
              >
                {tt('common.cancel')}
              </button>
              <button
                class="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-sm font-medium transition-colors"
                onClick={handleReset}
                disabled={resetLoading()}
              >
                {resetLoading() ? tt('common.loading') : tt('commit.resetToThis')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>

    {/* ── Tag creation dialog ── */}
    <Show when={showTag()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div class="w-96 rounded-xl bg-[#5a5a5e] border border-white/15 shadow-2xl animate-modal-enter">
          <div class="flex items-center justify-between px-4 py-3 border-b border-white/10">
            <h2 class="text-sm font-bold">{tt('commit.createTag')}</h2>
            <button
              class="text-xs opacity-50 hover:text-red-400 transition-colors"
              onClick={closeTagDialog}
            >
              {tt('common.close')}
            </button>
          </div>
          <div class="p-4 space-y-3">
            <div>
              <label class="block text-xs font-medium mb-1 opacity-70">{tt('commit.tagName')}</label>
              <input
                class="w-full p-2 rounded-lg bg-white/10 border border-white/10 text-white text-sm focus:outline-none focus:border-cyan-400/50 placeholder-white/30"
                placeholder={tt('commit.tagNamePlaceholder')}
                value={tagName()}
                onInput={(e) => setTagName(e.currentTarget.value)}
                disabled={tagLoading()}
                onKeyDown={(e) => { if (e.key === 'Enter') handleCreateTag(); }}
              />
            </div>
            <Show when={tagError()}>
              <div class="p-2 rounded bg-red-500/20 border border-red-500/30 text-red-200 text-xs">
                {tagError()}
              </div>
            </Show>
            <div class="flex gap-2 justify-end">
              <button
                class="px-4 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-colors"
                onClick={closeTagDialog}
              >
                {tt('common.cancel')}
              </button>
              <button
                class="px-4 py-1.5 rounded-lg bg-cyan-500/30 hover:bg-cyan-500/50 disabled:opacity-30 text-sm font-medium transition-colors"
                onClick={handleCreateTag}
                disabled={tagLoading() || !tagName().trim()}
              >
                {tagLoading() ? tt('common.loading') : tt('common.create')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>

    {/* ── Delete branch dialog ── */}
    <Show when={deleteBranchPhase() && deleteBranchTarget()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <div class={`w-96 rounded-xl bg-[#5a5a5e] border border-white/15 shadow-2xl ${
          deleteBranchPhase() === 'enter' ? 'animate-modal-enter' : 'animate-modal-exit'
        }`}>
          <div class="flex items-center justify-between px-4 py-3 border-b border-white/10">
            <h2 class="text-sm font-bold text-red-400">{tt('commit.deleteBranch')}</h2>
            <button
              class="text-xs opacity-50 hover:text-red-400 transition-colors"
              onClick={closeDeleteBranchDialog}
            >
              {tt('common.close')}
            </button>
          </div>
          <div class="p-4 space-y-4">
            <div>
              <label class="block text-xs font-medium mb-1 opacity-70">{tt('repo.branchName')}</label>
              <div class="text-sm font-mono px-3 py-2 rounded-lg bg-white/10 border border-white/10">
                {deleteBranchTarget()}
              </div>
            </div>
            <div>
              <label class="block text-xs font-medium mb-2 opacity-70">{tt('commit.deleteScopeLabel')}</label>
              <div class="space-y-2">
                <label class="flex items-center gap-2 p-2 rounded-lg hover:bg-white/5 cursor-pointer transition-colors">
                  <input
                    type="radio"
                    name="deleteScope"
                    class="accent-cyan-400"
                    checked={deleteScope() === 'local'}
                    onChange={() => setDeleteScope('local')}
                  />
                  <span class="text-sm">{tt('commit.scopeLocal')}</span>
                </label>
                <label class="flex items-center gap-2 p-2 rounded-lg hover:bg-white/5 cursor-pointer transition-colors">
                  <input
                    type="radio"
                    name="deleteScope"
                    class="accent-purple-400"
                    checked={deleteScope() === 'remote'}
                    onChange={() => setDeleteScope('remote')}
                  />
                  <span class="text-sm">{tt('commit.scopeRemote')}</span>
                </label>
                <label class="flex items-center gap-2 p-2 rounded-lg hover:bg-white/5 cursor-pointer transition-colors">
                  <input
                    type="radio"
                    name="deleteScope"
                    class="accent-red-400"
                    checked={deleteScope() === 'both'}
                    onChange={() => setDeleteScope('both')}
                  />
                  <span class="text-sm">{tt('commit.scopeBoth')}</span>
                </label>
              </div>
            </div>
            <Show when={deleteError()}>
              <div class="p-2 rounded bg-red-500/20 border border-red-500/30 text-red-200 text-xs">
                {deleteError()}
              </div>
            </Show>
            <div class="flex gap-2 justify-end">
              <button
                class="px-4 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-colors"
                onClick={closeDeleteBranchDialog}
                disabled={deleteLoading()}
              >
                {tt('common.cancel')}
              </button>
              <button
                class="px-4 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 text-sm font-medium transition-colors"
                onClick={handleDeleteBranchConfirm}
                disabled={deleteLoading()}
              >
                {deleteLoading() ? tt('commit.deleting') : tt('commit.confirmDelete')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
    </>
  );
};

export default CommitGraph;
