import { beforeEach, describe, it, expect, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const pdfMocks = vi.hoisted(() => ({
  create: vi.fn(),
  getText: vi.fn(async () => ({ text: ' PDF content ' })),
  destroy: vi.fn(async () => {}),
}));

vi.mock('pdf-parse', () => ({
  PDFParse: class {
    constructor(options) {
      pdfMocks.create(options);
    }

    getText = pdfMocks.getText;
    destroy = pdfMocks.destroy;
  },
}));

import { loadResume } from '../src/resume.js';

async function withTempFile(ext, content, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-test-'));
  const file = path.join(dir, `temp${ext}`);
  await fs.writeFile(file, content);
  try {
    return await fn(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('loadResume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('trims plain text files', async () => {
    const result = await withTempFile('.txt', '  hello world  ', loadResume);
    expect(result).toBe('hello world');
  });

  it('strips markdown formatting', async () => {
    const md = '# Title\n\n**bold** text\n';
    const result = await withTempFile('.md', md, loadResume);
    expect(result).toBe('Title\n\nbold text');
  });

  it('strips markdown formatting for .markdown files', async () => {
    const md = '# Title\n\n**bold** text\n';
    const result = await withTempFile('.markdown', md, loadResume);
    expect(result).toBe('Title\n\nbold text');
  });

  it('strips markdown formatting for .mdx files', async () => {
    const md = '# Title\n\n**bold** text\n';
    const result = await withTempFile('.mdx', md, loadResume);
    expect(result).toBe('Title\n\nbold text');
  });

  it('handles .markdown extension case-insensitively', async () => {
    const md = '# Heading\n\n*italic* text';
    const result = await withTempFile('.MARKDOWN', md, loadResume);
    expect(result).toBe('Heading\n\nitalic text');
  });

  it('uses pdf-parse for PDF files and destroys the parser after extraction', async () => {
    const result = await withTempFile('.pdf', 'dummy', loadResume);
    expect(result).toBe('PDF content');
    expect(pdfMocks.create).toHaveBeenCalledExactlyOnceWith({ data: Buffer.from('dummy') });
    expect(pdfMocks.getText).toHaveBeenCalledExactlyOnceWith({ pageJoiner: '' });
    expect(pdfMocks.destroy).toHaveBeenCalledTimes(1);
    expect(pdfMocks.getText.mock.invocationCallOrder[0])
      .toBeLessThan(pdfMocks.destroy.mock.invocationCallOrder[0]);
  });

  it('destroys a failed PDF parser and preserves the import error and telemetry', async () => {
    const failure = new Error('Invalid PDF');
    const record = vi.fn();
    pdfMocks.getText.mockRejectedValueOnce(failure);
    await withTempFile('.pdf', 'dummy', async file => {
      await expect(loadResume(file, { telemetry: { record } })).rejects.toBe(failure);
    });
    expect(pdfMocks.destroy).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      event: 'resume-import',
      status: 'error',
      message: failure.message,
    }));
  });

  it('handles PDFs whose parser returns no text', async () => {
    pdfMocks.getText.mockResolvedValueOnce({ text: undefined });
    const result = await withTempFile('.pdf', 'dummy', loadResume);
    expect(result).toBe('');
    expect(pdfMocks.destroy).toHaveBeenCalledTimes(1);
  });

  it('handles uppercase PDF extension', async () => {
    const result = await withTempFile('.PDF', 'dummy', loadResume);
    expect(result).toBe('PDF content');
  });

  it('returns text and metadata when requested', async () => {
    const content = '# Title\n\n**bold** text\n';
    const result = await withTempFile('.md', content, file =>
      loadResume(file, { withMetadata: true })
    );

    expect(result).toEqual({
      text: 'Title\n\nbold text',
      metadata: expect.objectContaining({
        extension: '.md',
        format: 'markdown',
        bytes: Buffer.byteLength(content),
        characters: 16,
        lineCount: 3,
        wordCount: 3,
      }),
    });
  });

  it('flags ATS warning signals when tables or images are present', async () => {
    const content = [
      '# Title',
      '',
      '| Skill | Years |',
      '| ----- | ----- |',
      '| JS    | 10    |',
      '',
      '![Diagram](diagram.png)',
    ].join('\n');

    const result = await withTempFile('.md', content, file =>
      loadResume(file, { withMetadata: true })
    );

    expect(result.metadata.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tables',
          message: expect.stringContaining('table'),
        }),
        expect.objectContaining({
          type: 'images',
          message: expect.stringContaining('image'),
        }),
      ])
    );
  });

  it('annotates metadata with ambiguities, placeholders, and confidence heuristics', async () => {
    const content = [
      '## Experience',
      'Senior Developer at Acme Corp',
      '- Increased revenue by XX% year over year while leading a distributed team ' +
        'of seven engineers.',
      '- Shipped analytics dashboards adopted by 12 partner teams across the organization.',
      '',
      '## Education',
      'Your Title Here',
      'Bachelor of Science — Jan 20XX - Present',
      '',
      '# Summary',
      'Jan - Present',
      'Leading strategic initiatives across teams.',
      '',
      '| Skill | Level |',
      '| ----- | ----- |',
      '| Collaboration | High |',
      '',
      '![Workflow](workflow.png)',
    ].join('\n');

    const result = await withTempFile('.md', content, file =>
      loadResume(file, { withMetadata: true })
    );

    expect(result.metadata.confidence).toMatchObject({
      score: expect.any(Number),
      signals: expect.arrayContaining([
        expect.stringContaining('resume heading'),
        expect.stringContaining('bullet'),
      ]),
    });
    expect(result.metadata.confidence.score).toBeGreaterThanOrEqual(0.4);
    expect(result.metadata.confidence.score).toBeLessThanOrEqual(1);

    expect(result.metadata.ambiguities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'metric',
          value: 'XX%',
          location: expect.objectContaining({
            line: expect.any(Number),
            column: expect.any(Number),
          }),
        }),
        expect.objectContaining({
          type: 'date',
          value: '20XX',
          location: expect.objectContaining({
            line: expect.any(Number),
            column: expect.any(Number),
          }),
        }),
        expect.objectContaining({
          type: 'title',
          value: 'Your Title Here',
          location: expect.objectContaining({
            line: expect.any(Number),
            column: expect.any(Number),
          }),
        }),
        expect.objectContaining({ type: 'dates' }),
        expect.objectContaining({ type: 'metrics' }),
        expect.objectContaining({ type: 'titles' }),
      ])
    );
  });

  it('includes aggregate ambiguity hints for plain text resumes', async () => {
    const content = [
      'Summary',
      'Collaborative product builder focused on impact.',
      '',
      'Experience',
      'January - Present: Leading cross-team initiatives.',
    ].join('\n');

    const result = await withTempFile('.txt', content, file =>
      loadResume(file, { withMetadata: true })
    );

    expect(result.metadata.ambiguities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'dates' }),
        expect.objectContaining({ type: 'metrics' }),
        expect.objectContaining({ type: 'titles' }),
      ]),
    );

    const dateHint = result.metadata.ambiguities.find(entry => entry.type === 'dates');
    expect(dateHint?.location).toMatchObject({ line: 5, column: 1 });
  });

  it('retains duplicate placeholder values and preserves document order', async () => {
    const content = [
      'Experience',
      'Started Jan 20XX on project Phoenix',
      'Wrapped Feb 20XX after migration',
      'Your Title Here placeholder',
      'Another Your Title Here entry',
    ].join('\n');

    const result = await withTempFile('.txt', content, file =>
      loadResume(file, { withMetadata: true })
    );

    const reported = result.metadata.ambiguities
      .filter(item => item.value)
      .map(item => ({
        type: item.type,
        value: item.value,
        line: item.location.line,
      }));

    expect(reported).toEqual([
      { type: 'date', value: '20XX', line: 2 },
      { type: 'date', value: '20XX', line: 3 },
      { type: 'title', value: 'Your Title Here', line: 4 },
      { type: 'title', value: 'Your Title Here', line: 5 },
    ]);
  });

  it('emits resume-import telemetry when loading fails', async () => {
    const record = vi.fn();
    const telemetry = { record };
    const missingFile = path.join(os.tmpdir(), 'does-not-exist', 'resume.txt');

    await expect(
      loadResume(missingFile, { withMetadata: true, telemetry }),
    ).rejects.toThrow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'resume-import',
        status: 'error',
        filePath: path.resolve(missingFile),
        message: expect.stringMatching(/ENOENT|no such file/i),
      }),
    );
  });

  it('warns but does not fail when telemetry recording errors', async () => {
    const warn = vi.fn();
    const logger = { warn };
    const telemetry = {
      record: vi.fn(() => {
        throw new Error('telemetry service down');
      }),
    };
    const missingFile = path.join(os.tmpdir(), 'does-not-exist', 'resume.txt');

    await expect(
      loadResume(missingFile, { withMetadata: true, telemetry, logger }),
    ).rejects.toThrow();

    expect(warn).toHaveBeenCalledWith(
      'Failed to record resume-import telemetry',
      expect.any(Error),
    );
  });
});
