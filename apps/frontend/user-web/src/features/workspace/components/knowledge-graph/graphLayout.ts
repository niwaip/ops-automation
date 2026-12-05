import type {
  KnowledgeGraphEdge,
  KnowledgeGraphFileNode,
  KnowledgeGraphTagNode,
} from '../../../../api/workspace';

export interface PositionedGraphNode {
  id: string;
  kind: 'file' | 'tag';
  label: string;
  x: number;
  y: number;
  radius: number;
  degree: number;
  file?: KnowledgeGraphFileNode;
  tag?: KnowledgeGraphTagNode;
}

export interface GraphFilterOptions {
  folderFilter: string;
  showUntagged: boolean;
  minTagCount: number;
}

export interface FilteredGraphData {
  files: KnowledgeGraphFileNode[];
  tags: KnowledgeGraphTagNode[];
  edges: KnowledgeGraphEdge[];
}

export function filterKnowledgeGraphData(
  files: KnowledgeGraphFileNode[],
  tags: KnowledgeGraphTagNode[],
  edges: KnowledgeGraphEdge[],
  options: GraphFilterOptions
): FilteredGraphData {
  const folderFiles =
    options.folderFilter === 'all'
      ? files
      : files.filter((f) => f.folderPath === options.folderFilter);

  const allowedFileIds = new Set(
    folderFiles
      .filter((f) => (options.showUntagged ? true : f.tags.length > 0))
      .map((f) => f.id)
  );

  // Recompute tag counts within the active folder/file subset
  const localTagCounts = new Map<string, number>();
  for (const edge of edges) {
    if (allowedFileIds.has(edge.source)) {
      localTagCounts.set(edge.target, (localTagCounts.get(edge.target) || 0) + 1);
    }
  }

  const visibleTags = tags
    .map((t) => ({ ...t, count: localTagCounts.get(t.id) || 0 }))
    .filter((t) => t.count >= Math.max(1, options.minTagCount));

  const visibleTagIds = new Set(visibleTags.map((t) => t.id));
  const visibleEdges = edges.filter(
    (e) => allowedFileIds.has(e.source) && visibleTagIds.has(e.target)
  );

  // If minTagCount > 1 hid some tags, keep files that either still have a visible edge or (if showUntagged) had 0 tags originally
  const filesWithVisibleEdge = new Set(visibleEdges.map((e) => e.source));
  const visibleFiles = folderFiles.filter((f) => {
    if (!allowedFileIds.has(f.id)) return false;
    if (options.minTagCount > 1) {
      return filesWithVisibleEdge.has(f.id) || (options.showUntagged && f.tags.length === 0);
    }
    return true;
  });

  return {
    files: visibleFiles,
    tags: visibleTags,
    edges: visibleEdges,
  };
}

/**
 * Computes a deterministic, balanced 2D force-directed layout for a bipartite (file <-> tag) graph.
 */
export function computeBipartiteForceLayout(
  files: KnowledgeGraphFileNode[],
  tags: KnowledgeGraphTagNode[],
  edges: KnowledgeGraphEdge[],
  width = 1000,
  height = 680
): PositionedGraphNode[] {
  const nodes: PositionedGraphNode[] = [];
  const nodeMap = new Map<string, PositionedGraphNode>();
  const cx = width / 2;
  const cy = height / 2;

  const tagCount = Math.max(1, tags.length);
  tags.forEach((tag, idx) => {
    const angle = (2 * Math.PI * idx) / tagCount;
    const ringRadius = Math.min(width, height) * 0.22;
    const node: PositionedGraphNode = {
      id: tag.id,
      kind: 'tag',
      label: tag.label,
      x: cx + Math.cos(angle) * ringRadius,
      y: cy + Math.sin(angle) * ringRadius,
      radius: Math.min(28, 13 + Math.sqrt(tag.count) * 4),
      degree: tag.count,
      tag,
    };
    nodes.push(node);
    nodeMap.set(node.id, node);
  });

  const fileCount = Math.max(1, files.length);
  files.forEach((file, idx) => {
    const angle = (2 * Math.PI * idx) / fileCount + 0.3;
    const isUntagged = file.tags.length === 0;
    const ringRadius = Math.min(width, height) * (isUntagged ? 0.43 : 0.34);
    const node: PositionedGraphNode = {
      id: file.id,
      kind: 'file',
      label: file.name,
      x: cx + Math.cos(angle) * ringRadius,
      y: cy + Math.sin(angle) * ringRadius,
      radius: 11,
      degree: file.tags.length,
      file,
    };
    nodes.push(node);
    nodeMap.set(node.id, node);
  });

  if (nodes.length === 0) return nodes;

  const vx = new Float64Array(nodes.length);
  const vy = new Float64Array(nodes.length);
  const idxMap = new Map<string, number>();
  nodes.forEach((n, i) => idxMap.set(n.id, i));

  const iterations = Math.min(120, Math.max(50, nodes.length * 2));
  const repulsion = 3400;
  const springLength = 105;
  const springStrength = 0.06;
  const centerGravity = 0.025;
  const damping = 0.82;

  for (let iter = 0; iter < iterations; iter++) {
    // 1. Repulsion between all pairs
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        let dx = nodes[i].x - nodes[j].x;
        let dy = nodes[i].y - nodes[j].y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = (i % 2 === 0 ? 1 : -1) * 0.5;
          dy = (j % 2 === 0 ? 1 : -1) * 0.5;
          distSq = 0.5;
        }
        const dist = Math.sqrt(distSq);
        const minGap = nodes[i].radius + nodes[j].radius + 24;
        const force = repulsion / Math.max(distSq, minGap * 4);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        vx[i] += fx;
        vy[i] += fy;
        vx[j] -= fx;
        vy[j] -= fy;
      }
    }

    // 2. Spring attraction along edges
    for (const edge of edges) {
      const sIdx = idxMap.get(edge.source);
      const tIdx = idxMap.get(edge.target);
      if (sIdx === undefined || tIdx === undefined) continue;
      const dx = nodes[tIdx].x - nodes[sIdx].x;
      const dy = nodes[tIdx].y - nodes[sIdx].y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const delta = (dist - springLength) * springStrength;
      const fx = (dx / dist) * delta;
      const fy = (dy / dist) * delta;
      vx[sIdx] += fx;
      vy[sIdx] += fy;
      vx[tIdx] -= fx;
      vy[tIdx] -= fy;
    }

    // 3. Gentle gravity toward center + integrate
    for (let i = 0; i < nodes.length; i++) {
      vx[i] = (vx[i] + (cx - nodes[i].x) * centerGravity) * damping;
      vy[i] = (vy[i] + (cy - nodes[i].y) * centerGravity) * damping;
      nodes[i].x += Math.max(-18, Math.min(18, vx[i]));
      nodes[i].y += Math.max(-18, Math.min(18, vy[i]));
    }
  }

  return nodes;
}

export interface RelatedFileEntry {
  file: KnowledgeGraphFileNode;
  sharedTags: string[];
}

export function findRelatedFiles(
  targetFile: KnowledgeGraphFileNode,
  allFiles: KnowledgeGraphFileNode[]
): RelatedFileEntry[] {
  const targetTagKeys = new Set(targetFile.tags.map((t) => t.toLowerCase()));
  if (targetTagKeys.size === 0) return [];

  const related: RelatedFileEntry[] = [];
  for (const candidate of allFiles) {
    if (candidate.id === targetFile.id) continue;
    const sharedTags = candidate.tags.filter((t) => targetTagKeys.has(t.toLowerCase()));
    if (sharedTags.length > 0) {
      related.push({ file: candidate, sharedTags });
    }
  }

  return related.sort(
    (a, b) =>
      b.sharedTags.length - a.sharedTags.length ||
      new Date(b.file.updatedAt).getTime() - new Date(a.file.updatedAt).getTime()
  );
}
