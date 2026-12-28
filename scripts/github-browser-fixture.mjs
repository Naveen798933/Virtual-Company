import {writeFile} from 'node:fs/promises';
import {dynamicBrowserFixture} from '../src/qa/browserInfrastructureFixture.js';
const {files,plan}=dynamicBrowserFixture();
const assets=Object.entries(files).map(([path,content])=>({path,content:Buffer.from(content).toString('base64')}));
await writeFile(process.argv[2],JSON.stringify({assets,plan,entry:'src/server.js'}));
