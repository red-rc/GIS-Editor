import { bucketTool } from './bucketTool';
import { colorPickerTool } from './colorPickerTool';
import { drawTool } from './drawTool';
import { editTool } from './editTool';
import { eraserTool } from './eraserTool';
import { freehandTool } from './freehandTool';
import { cutTool } from './cutTool';
import { panTool } from './panTool';
import type { Tool, ToolDefinition } from './types';

/**
 * Toolbar catalog. Stage 5 implements Pan, Draw, Freehand, Eraser, Edit, Cut, Bucket, and Color Picker.
 */
export const toolCatalog: readonly ToolDefinition[] = [
  panTool.definition,
  drawTool.definition,
  freehandTool.definition,
  eraserTool.definition,
  editTool.definition,
  cutTool.definition,
  bucketTool.definition,
  colorPickerTool.definition,
];

export const implementedTools: readonly Tool[] = [
  panTool,
  drawTool,
  freehandTool,
  eraserTool,
  editTool,
  cutTool,
  bucketTool,
  colorPickerTool,
];
