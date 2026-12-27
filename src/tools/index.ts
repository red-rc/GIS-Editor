import { bucketTool } from './bucketTool';
import { drawTool } from './drawTool';
import { editTool } from './editTool';
import { eraserTool } from './eraserTool';
import { freehandTool } from './freehandTool';
import { cutTool } from './cutTool';
import { panTool } from './panTool';
import type { Tool, ToolDefinition } from './types';

/**
 * Toolbar catalog. Stage 5 implements Pan, Draw, Freehand, Eraser, Edit, Cut, and Bucket.
 */
export const toolCatalog: readonly ToolDefinition[] = [
  panTool.definition,
  drawTool.definition,
  freehandTool.definition,
  eraserTool.definition,
  editTool.definition,
  cutTool.definition,
  bucketTool.definition,
];

export const implementedTools: readonly Tool[] = [
  panTool,
  drawTool,
  freehandTool,
  eraserTool,
  editTool,
  cutTool,
  bucketTool,
];
