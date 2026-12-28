FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /opt/qa
RUN npm install --ignore-scripts --no-audit --no-fund --no-save playwright@1.66.1
COPY scripts/github-browser-worker.mjs /opt/qa/runner.mjs
USER pwuser
ENTRYPOINT ["node","/opt/qa/runner.mjs"]
