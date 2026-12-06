import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KnowledgeGraphEdge } from '../../../../api/workspace';
import type { PositionedGraphNode } from './graphLayout';

interface KnowledgeGraphCanvasProps {
  nodes: PositionedGraphNode[];
  edges: KnowledgeGraphEdge[];
  selectedNodeId: string | null;
  searchMatchedIds: Set<string>;
  focusNodeId: string | null;
  resetSignal: number;
  onSelectNode: (nodeId: string | null) => void;
}

export function KnowledgeGraphCanvas({
  nodes,
  edges,
  selectedNodeId,
  searchMatchedIds,
  focusNodeId,
  resetSignal,
  onSelectNode,
}: KnowledgeGraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [transform, setTransform] = useState({ x: 0, y: 0, scale: 1 });
  const [dragPositions, setDragPositions] = useState<Record<string, { x: number; y: number }>>({});

  const didDragNodeRef = useRef(false);
  const panStateRef = useRef<{
    active: boolean;
    mode: 'pan' | 'node';
    nodeId?: string;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  // Reset drag overrides & auto-fit viewport to center the graph inside the visible canvas
  useEffect(() => {
    setDragPositions({});
    const container = containerRef.current;
    if (!container || nodes.length === 0) {
      setTransform({ x: 0, y: 0, scale: 1 });
      return;
    }

    const fitToContainer = () => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const n of nodes) {
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;
      }

      const graphW = Math.max(120, maxX - minX + 140);
      const graphH = Math.max(120, maxY - minY + 110);
      const scale = Math.min(1.05, Math.max(0.45, Math.min(rect.width / graphW, rect.height / graphH)));
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;

      setTransform({
        scale,
        x: rect.width / 2 - centerX * scale,
        y: rect.height / 2 - centerY * scale,
      });
    };

    fitToContainer();
    const rafId = requestAnimationFrame(fitToContainer);
    return () => cancelAnimationFrame(rafId);
  }, [nodes, resetSignal]);

  const effectiveNodes = useMemo(
    () =>
      nodes.map((n) => {
        const override = dragPositions[n.id];
        return override ? { ...n, x: override.x, y: override.y } : n;
      }),
    [nodes, dragPositions]
  );

  const nodeById = useMemo(
    () => new Map(effectiveNodes.map((n) => [n.id, n])),
    [effectiveNodes]
  );

  // Center viewport on focusNodeId when search or selection requests focus
  useEffect(() => {
    if (!focusNodeId || !containerRef.current) return;
    const target = nodeById.get(focusNodeId);
    if (!target) return;
    const rect = containerRef.current.getBoundingClientRect();
    const nextScale = Math.max(transform.scale, 1.15);
    setTransform({
      scale: nextScale,
      x: rect.width / 2 - target.x * nextScale,
      y: rect.height / 2 - target.y * nextScale,
    });
  }, [focusNodeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeHighlightId = hoveredNodeId || selectedNodeId;
  const highlightedIds = useMemo(() => {
    const set = new Set<string>();
    if (!activeHighlightId) return set;
    set.add(activeHighlightId);
    for (const edge of edges) {
      if (edge.source === activeHighlightId) set.add(edge.target);
      if (edge.target === activeHighlightId) set.add(edge.source);
    }
    return set;
  }, [activeHighlightId, edges]);

  const handleWheel = useCallback((e: React.WheelEvent<SVGSVGElement>) => {
    const rect = e.currentTarget?.getBoundingClientRect() ?? containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const clientX = e.clientX;
    const clientY = e.clientY;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    setTransform((prev) => {
      const nextScale = Math.min(2.8, Math.max(0.35, prev.scale * factor));
      const mouseX = clientX - rect.left;
      const mouseY = clientY - rect.top;
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: mouseX - (mouseX - prev.x) * ratio,
        y: mouseY - (mouseY - prev.y) * ratio,
      };
    });
  }, []);

  const handleBackgroundMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    panStateRef.current = {
      active: true,
      mode: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      originX: transform.x,
      originY: transform.y,
      moved: false,
    };
  };

  const handleNodeMouseDown = (e: React.MouseEvent, node: PositionedGraphNode) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    panStateRef.current = {
      active: true,
      mode: 'node',
      nodeId: node.id,
      startX: e.clientX,
      startY: e.clientY,
      originX: node.x,
      originY: node.y,
      moved: false,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const state = panStateRef.current;
    if (!state || !state.active) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      state.moved = true;
    }
    if (state.mode === 'pan') {
      setTransform((prev) => ({
        ...prev,
        x: state.originX + dx,
        y: state.originY + dy,
      }));
    } else if (state.mode === 'node' && state.nodeId) {
      setDragPositions((prev) => ({
        ...prev,
        [state.nodeId!]: {
          x: state.originX + dx / transform.scale,
          y: state.originY + dy / transform.scale,
        },
      }));
    }
  };

  const handleMouseUp = () => {
    const state = panStateRef.current;
    if (state && state.moved && state.mode === 'node') {
      didDragNodeRef.current = true;
    } else if (state && !state.moved && state.mode === 'pan') {
      onSelectNode(null);
    }
    panStateRef.current = null;
  };

  return (
    <div
      ref={containerRef}
      style={{
        flex: 1,
        position: 'relative',
        overflow: 'hidden',
        background:
          'radial-gradient(circle at 50% 45%, rgba(99, 102, 241, 0.08), transparent 68%)',
      }}
    >
      <svg
        width="100%"
        height="100%"
        style={{ display: 'block', cursor: 'grab', userSelect: 'none' }}
        onWheel={handleWheel}
        onMouseDown={handleBackgroundMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      >
        <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
          {/* Edges */}
          {edges.map((edge) => {
            const source = nodeById.get(edge.source);
            const target = nodeById.get(edge.target);
            if (!source || !target) return null;
            const isHighlighted =
              activeHighlightId &&
              (edge.source === activeHighlightId || edge.target === activeHighlightId);
            const isDimmed = Boolean(activeHighlightId && !isHighlighted);

            return (
              <line
                key={`${edge.source}__${edge.target}`}
                x1={source.x}
                y1={source.y}
                x2={target.x}
                y2={target.y}
                stroke={isHighlighted ? '#818cf8' : 'rgba(148, 163, 184, 0.28)'}
                strokeWidth={isHighlighted ? 2 : 1}
                strokeOpacity={isDimmed ? 0.14 : isHighlighted ? 0.95 : 0.7}
              />
            );
          })}

          {/* Nodes */}
          {effectiveNodes.map((node) => {
            const isSelected = selectedNodeId === node.id;
            const isSearchMatch = searchMatchedIds.has(node.id);
            const isHighlighted = highlightedIds.has(node.id);
            const isDimmed = Boolean(activeHighlightId && !isHighlighted && !isSearchMatch);
            const isUntaggedFile = node.kind === 'file' && node.degree === 0;
            const shortLabel =
              node.label.length > 18 ? `${node.label.slice(0, 16)}…` : node.label;

            return (
              <g
                key={node.id}
                transform={`translate(${node.x}, ${node.y})`}
                style={{ cursor: 'pointer', opacity: isDimmed ? 0.22 : 1, transition: 'opacity 140ms ease' }}
                onMouseEnter={() => setHoveredNodeId(node.id)}
                onMouseLeave={() => setHoveredNodeId(null)}
                onMouseDown={(e) => handleNodeMouseDown(e, node)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (didDragNodeRef.current) {
                    didDragNodeRef.current = false;
                    return;
                  }
                  onSelectNode(node.id);
                }}
              >
                {(isSelected || isSearchMatch) && (
                  <circle
                    r={node.radius + 6}
                    fill="none"
                    stroke={isSearchMatch ? '#f59e0b' : '#a78bfa'}
                    strokeWidth={2}
                    strokeOpacity={0.9}
                  />
                )}
                {node.kind === 'tag' ? (
                  <circle
                    r={node.radius}
                    fill={isSelected || isHighlighted ? '#7c3aed' : '#4f46e5'}
                    fillOpacity={0.88}
                    stroke="#c4b5fd"
                    strokeWidth={isSelected ? 2.2 : 1.2}
                  />
                ) : node.kind === 'folder' ? (
                  <circle
                    r={node.radius}
                    fill={isSelected || isHighlighted ? '#d97706' : '#f59e0b'}
                    fillOpacity={0.88}
                    stroke="#fde68a"
                    strokeWidth={isSelected ? 2.2 : 1.2}
                  />
                ) : (
                  <circle
                    r={node.radius}
                    fill={isUntaggedFile ? '#475569' : '#0ea5e9'}
                    fillOpacity={isUntaggedFile ? 0.65 : 0.9}
                    stroke={isSelected ? '#7dd3fc' : '#e2e8f0'}
                    strokeDasharray={isUntaggedFile ? '3 2' : undefined}
                    strokeWidth={isSelected ? 2.2 : 1}
                  />
                )}

                <text
                  y={node.radius + 11}
                  textAnchor="middle"
                  fill={
                    node.kind === 'tag'
                      ? '#ddd6fe'
                      : node.kind === 'folder'
                      ? '#fde68a'
                      : '#e2e8f0'
                  }
                  fontSize={node.kind === 'file' ? 10 : 11}
                  fontWeight={node.kind !== 'file' || isSelected ? 600 : 400}
                  style={{ pointerEvents: 'none' }}
                >
                  {node.kind === 'tag'
                    ? `#${shortLabel} (${node.degree})`
                    : node.kind === 'folder'
                    ? `📁 ${shortLabel} (${node.degree})`
                    : shortLabel}
                </text>
              </g>
            );
          })}
        </g>
      </svg>

      {/* Legend */}
      <div
        style={{
          position: 'absolute',
          left: 14,
          bottom: 14,
          padding: '6px 10px',
          borderRadius: 8,
          background: 'rgba(15, 23, 42, 0.78)',
          border: '1px solid rgba(255,255,255,0.08)',
          display: 'flex',
          gap: 12,
          fontSize: 11.5,
          color: '#cbd5e1',
          pointerEvents: 'none',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#f59e0b', display: 'inline-block' }} />
          目录
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#4f46e5', display: 'inline-block' }} />
          标签 (Tag)
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#0ea5e9', display: 'inline-block' }} />
          已打标文档
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#475569', border: '1px dashed #cbd5e1', display: 'inline-block' }} />
          未打标文档
        </span>
      </div>
    </div>
  );
}
