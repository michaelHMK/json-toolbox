import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseJsonPreservingNumberLiterals } from '../src/core/json.js';
import {
  emitProperties,
  parseProperties,
  propertiesToJson,
  propertiesToYaml,
  tryJsonToProperties,
} from '../src/core/properties.js';
import { createFormatSource } from './format-data.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')));
const sizeMiB = Number(args['size-mib'] || 25);
const crLines = Number(args['cr-lines'] || 150000);
const samples = Number(args.samples || 3);
if (!(sizeMiB > 0 && Number.isInteger(crLines) && crLines > 0 && Number.isInteger(samples) && samples > 0)) {
  throw new Error('Invalid benchmark size, CR line count, or sample count');
}

function buildGroupedProperties(sizeMiBTarget, { escaped = false } = {}) {
  const sampleGroup = Array.from(
    { length: 10 },
    (_, k) => `services.svc99999.prop${k}=value_99999_${k}_padding_padding_padding_padding_padding_padding`,
  ).join('\n');
  const groupCount = Math.max(4, Math.ceil((sizeMiBTarget * 1024 * 1024) / (Buffer.byteLength(sampleGroup) + 1)));
  const lines = [];
  for (let g = 0; g < groupCount; g++) {
    const lastGroup = escaped && g === groupCount - 1;
    for (let k = 0; k < 10; k++) {
      if (lastGroup && k === 8) {
        lines.push(`services.svc${g}.prop\\.8=value_${g}_8_padding_padding_padding_padding_padding_padding`);
      } else if (lastGroup && k === 9) {
        lines.push(`services.svc${g}.prop9=value_${g}\\t9_padding_padding_padding_padding_padding_padding`);
      } else {
        lines.push(`services.svc${g}.prop${k}=value_${g}_${k}_padding_padding_padding_padding_padding_padding`);
      }
    }
  }
  return lines.join('\n');
}

function createLineEndingSources(count) {
  const lines = new Array(count);
  for (let i = 0; i < count; i++) lines[i] = `app.k${i}=v${i}`;
  return {
    lf: lines.join('\n'),
    cr: lines.join('\r'),
  };
}

function measureSamples(fn, count) {
  const timings = [];
  let lastResult;
  for (let i = 0; i < count; i++) {
    lastResult = undefined;
    globalThis.gc?.();
    const start = performance.now();
    lastResult = fn();
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return {
    medianMs: +timings[Math.floor(count / 2)].toFixed(2),
    lastResult,
  };
}

if (args.child) {
  const op = args.child;
  if (op === 'nativeJson' || op === 'jsonToProperties') {
    const text = createFormatSource('canon', sizeMiB);
    const warm = parseJsonPreservingNumberLiterals('[{"id":1,"value":1.20}]');
    emitProperties(warm.data, { numberLiterals: warm.numberLiterals });
    tryJsonToProperties('[{"id":1,"value":1.20}]');

    let fastPath = true;
    const { medianMs, lastResult } = measureSamples(() => {
      if (op === 'nativeJson') return JSON.stringify(JSON.parse(text), null, 2);
      const fast = tryJsonToProperties(text);
      if (fast !== null) return fast;
      fastPath = false;
      const { data, numberLiterals } = parseJsonPreservingNumberLiterals(text);
      return emitProperties(data, { numberLiterals });
    }, samples);

    console.log(JSON.stringify({
      ...(op === 'jsonToProperties' ? { fastPath } : {}),
      medianMs,
      peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
      inputMiB: +(Buffer.byteLength(text) / 1024 / 1024).toFixed(2),
      outputLength: lastResult.length,
    }));
  } else if (op === 'nativePropsJson'
    || op === 'propertiesToJson'
    || op === 'propertiesToJsonEscape'
    || op === 'propertiesToYaml'
    || op === 'propertiesToYamlEscape') {
    const escaped = op === 'propertiesToJsonEscape' || op === 'propertiesToYamlEscape';
    const propsText = buildGroupedProperties(sizeMiB, { escaped });
    const inputText = op === 'nativePropsJson'
      ? propertiesToJson(propsText, { indent: '2' }).text
      : propsText;

    propertiesToJson('a.b=1\na.c=\\t2\na.d\\.e=3\n', { indent: '2' });
    propertiesToYaml('a.b=1\na.c=\\t2\na.d\\.e=3\n');

    const { medianMs, lastResult } = measureSamples(() => {
      if (op === 'nativePropsJson') return JSON.stringify(JSON.parse(inputText), null, 2);
      if (op === 'propertiesToJson' || op === 'propertiesToJsonEscape') {
        return propertiesToJson(inputText, { indent: '2' }).text;
      }
      return propertiesToYaml(inputText).text;
    }, samples);

    if (op === 'propertiesToJsonEscape') {
      JSON.parse(lastResult);
    }

    console.log(JSON.stringify({
      medianMs,
      peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
      inputMiB: +(Buffer.byteLength(inputText) / 1024 / 1024).toFixed(2),
      outputLength: lastResult.length,
    }));
  } else if (op === 'crVsLf') {
    const { lf, cr } = createLineEndingSources(crLines);
    parseProperties('app.k0=v0\napp.k1=v1');
    parseProperties('app.k0=v0\rapp.k1=v1');
    propertiesToJson('app.k0=v0\napp.k1=v1', { indent: '2' });
    propertiesToJson('app.k0=v0\rapp.k1=v1', { indent: '2' });

    const parseLf = measureSamples(() => parseProperties(lf), samples);
    const parseCr = measureSamples(() => parseProperties(cr), samples);
    const jsonLf = measureSamples(() => propertiesToJson(lf, { indent: '2' }).text, samples);
    const jsonCr = measureSamples(() => propertiesToJson(cr, { indent: '2' }).text, samples);

    if (jsonLf.lastResult !== jsonCr.lastResult) {
      throw new Error('LF and CR outputs diverged');
    }

    console.log(JSON.stringify({
      lines: crLines,
      inputMiB: +(Buffer.byteLength(lf) / 1024 / 1024).toFixed(2),
      parseLfMs: parseLf.medianMs,
      parseCrMs: parseCr.medianMs,
      jsonLfMs: jsonLf.medianMs,
      jsonCrMs: jsonCr.medianMs,
      peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
    }));
  } else {
    throw new Error(`Unknown child operation: ${op}`);
  }
} else {
  const operations = [
    'nativeJson',
    'jsonToProperties',
    'nativePropsJson',
    'propertiesToJson',
    'propertiesToJsonEscape',
    'propertiesToYaml',
    'propertiesToYamlEscape',
    'crVsLf',
  ];
  const results = {};
  for (const op of operations) {
    const child = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        fileURLToPath(import.meta.url),
        `--child=${op}`,
        `--size-mib=${sizeMiB}`,
        `--cr-lines=${crLines}`,
        `--samples=${samples}`,
      ],
      { encoding: 'utf8' },
    );
    if (child.status !== 0) throw new Error(child.stderr || `Benchmark exited ${child.status}`);
    results[op] = JSON.parse(child.stdout);
  }

  const jsonToPropertiesRatio = +(results.jsonToProperties.medianMs / results.nativeJson.medianMs).toFixed(2);
  const propertiesToJsonRatio = +(results.propertiesToJson.medianMs / results.nativePropsJson.medianMs).toFixed(2);
  const escapeJsonRatio = +(results.propertiesToJsonEscape.medianMs / results.propertiesToJson.medianMs).toFixed(2);
  const escapeYamlRatio = +(results.propertiesToYamlEscape.medianMs / results.propertiesToYaml.medianMs).toFixed(2);
  const crParseRatio = +(results.crVsLf.parseCrMs / results.crVsLf.parseLfMs).toFixed(2);
  const crJsonRatio = +(results.crVsLf.jsonCrMs / results.crVsLf.jsonLfMs).toFixed(2);

  console.log(JSON.stringify({
    node: process.version,
    jsonToPropertiesRatio,
    propertiesToJsonRatio,
    escapeJsonRatio,
    escapeYamlRatio,
    crParseRatio,
    crJsonRatio,
    ...results,
  }));

  if (args['assert-ratio']) {
    const budget = Number(args['assert-ratio']);
    if (!results.jsonToProperties.fastPath
      || jsonToPropertiesRatio > budget
      || propertiesToJsonRatio > budget * 1.5
      || escapeJsonRatio > 1.4
      || escapeYamlRatio > 1.4
      || crParseRatio > 2
      || crJsonRatio > 2) {
      process.exitCode = 1;
    }
  }
}
