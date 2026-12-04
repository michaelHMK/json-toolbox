import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseJsonPreservingNumberLiterals } from '../src/core/json.js';
import { emitYaml, tryJsonToYaml } from '../src/core/yaml-emit.js';
import { yamlToJson, yamlToProperties } from '../src/core/yaml-to-json.js';
import { createFormatSource } from './format-data.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')));
const sizeMiB = Number(args['size-mib'] || 25);
const yamlSizeMiB = Number(args['yaml-size-mib'] || 5);
const samples = Number(args.samples || 3);
if (!(sizeMiB > 0 && yamlSizeMiB > 0 && Number.isInteger(samples) && samples > 0)) {
  throw new Error('Invalid benchmark size or sample count');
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
  if (op === 'native' || op === 'jsonToYaml') {
    const text = createFormatSource('canon', sizeMiB);
    // Warm up JIT without retaining a full-size output.
    const warm = parseJsonPreservingNumberLiterals('[{"id":1,"value":1.20}]');
    emitYaml(warm.data, { numberLiterals: warm.numberLiterals });
    tryJsonToYaml('[{"id":1,"value":1.20}]');

    let fastPath = true;
    const { medianMs, lastResult } = measureSamples(() => {
      if (op === 'native') return JSON.stringify(JSON.parse(text), null, 2);
      const fast = tryJsonToYaml(text);
      if (fast !== null) return fast;
      fastPath = false;
      const { data, numberLiterals } = parseJsonPreservingNumberLiterals(text);
      return emitYaml(data, { numberLiterals });
    }, samples);

    console.log(JSON.stringify({
      ...(op === 'jsonToYaml' ? { fastPath } : {}),
      medianMs,
      peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
      inputMiB: +(Buffer.byteLength(text) / 1024 / 1024).toFixed(2),
      outputLength: lastResult.length,
    }));
  } else if (op === 'nativeYamlBase' || op === 'yamlToJson' || op === 'yamlToProperties') {
    const sourceJson = createFormatSource('canon', yamlSizeMiB);
    const yamlInput = op === 'nativeYamlBase'
      ? null
      : (tryJsonToYaml(sourceJson) ?? (() => {
          const parsed = parseJsonPreservingNumberLiterals(sourceJson);
          return emitYaml(parsed.data, { numberLiterals: parsed.numberLiterals });
        })());
    const inputText = op === 'nativeYamlBase' ? sourceJson : yamlInput;

    yamlToJson('- id: 1\n  value: 1.20\n', { indent: '2' });
    yamlToProperties('- id: 1\n  value: 1.20\n');

    const { medianMs, lastResult } = measureSamples(() => {
      if (op === 'nativeYamlBase') return JSON.stringify(JSON.parse(sourceJson), null, 2);
      if (op === 'yamlToJson') return yamlToJson(yamlInput, { indent: '2' }).text;
      return yamlToProperties(yamlInput).text;
    }, samples);

    console.log(JSON.stringify({
      medianMs,
      peakRssMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(2),
      inputMiB: +(Buffer.byteLength(inputText) / 1024 / 1024).toFixed(2),
      outputLength: lastResult.length,
    }));
  } else {
    throw new Error(`Unknown child operation: ${op}`);
  }
} else {
  const operations = ['native', 'jsonToYaml', 'nativeYamlBase', 'yamlToJson', 'yamlToProperties'];
  const results = {};
  for (const op of operations) {
    const child = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        fileURLToPath(import.meta.url),
        `--child=${op}`,
        `--size-mib=${sizeMiB}`,
        `--yaml-size-mib=${yamlSizeMiB}`,
        `--samples=${samples}`,
      ],
      { encoding: 'utf8' },
    );
    if (child.status !== 0) throw new Error(child.stderr || `Benchmark exited ${child.status}`);
    results[op] = JSON.parse(child.stdout);
  }

  const jsonToYamlRatio = +(results.jsonToYaml.medianMs / results.native.medianMs).toFixed(2);
  const yamlToJsonRatio = +(results.yamlToJson.medianMs / results.nativeYamlBase.medianMs).toFixed(2);
  const yamlToPropertiesRatio = +(results.yamlToProperties.medianMs / results.nativeYamlBase.medianMs).toFixed(2);

  console.log(JSON.stringify({
    node: process.version,
    jsonToYamlRatio,
    yamlToJsonRatio,
    yamlToPropertiesRatio,
    ...results,
  }));

  if (args['assert-ratio']) {
    const budget = Number(args['assert-ratio']);
    if (!results.jsonToYaml.fastPath
      || jsonToYamlRatio > budget
      || yamlToJsonRatio > budget * 5
      || yamlToPropertiesRatio > budget * 5) {
      process.exitCode = 1;
    }
  }
}
