import { describe, expect, it } from 'vitest';
import {
  convertGeminiContentsToOllama,
  convertGeminiToolsToOllama,
} from '../src/assistant/ollama.js';

describe('Local Gemma 4 (Ollama) adapter', () => {
  it('converts Gemini tool declarations with UPPERCASE types to standard JSON Schema for Ollama', () => {
    const tools = convertGeminiToolsToOllama([
      {
        name: 'create_task',
        description: 'إنشاء مهمة جديدة',
        parameters: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING', description: 'عنوان المهمة' },
            durationMin: { type: 'INTEGER' },
            tags: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['title'],
        },
      },
    ]);

    expect(tools).toHaveLength(1);
    expect(tools[0].type).toBe('function');
    expect(tools[0].function.name).toBe('create_task');
    const params = tools[0].function.parameters as {
      type: string;
      properties: Record<string, { type: string; items?: { type: string } }>;
    };
    expect(params.type).toBe('object');
    expect(params.properties.title.type).toBe('string');
    expect(params.properties.durationMin.type).toBe('integer');
    expect(params.properties.tags.type).toBe('array');
    expect(params.properties.tags.items?.type).toBe('string');
  });

  it('converts multi-turn contents including tool calls, tool results, and screenshots for Gemma 4', () => {
    const msgs = convertGeminiContentsToOllama('أنت جسر', [
      { role: 'user', parts: [{ text: 'شوف شاشتي' }] },
      {
        role: 'model',
        parts: [{ functionCall: { name: 'look_at_screen', args: { monitor: 1 } } }],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'look_at_screen', response: { ok: true } } },
          { inline_data: { mime_type: 'image/jpeg', data: 'BASE64_IMG_DATA' } },
        ],
      },
    ]);

    expect(msgs[0]).toEqual({ role: 'system', content: 'أنت جسر' });
    expect(msgs[1]).toEqual({ role: 'user', content: 'شوف شاشتي' });
    expect(msgs[2].role).toBe('assistant');
    expect(msgs[2].tool_calls?.[0]?.function.name).toBe('look_at_screen');
    expect(msgs[3].role).toBe('tool');
    expect(msgs[3].tool_name).toBe('look_at_screen');
    expect(msgs[4].role).toBe('user');
    expect(msgs[4].images).toEqual(['BASE64_IMG_DATA']);
  });
});
