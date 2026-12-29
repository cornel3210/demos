FROM worklane-web
COPY --from=demo-files demo-server.js ./demo/demo-server.js
COPY content.json ./
ENV WORKLANE_DEMO=1 DEMO_BIND=0.0.0.0
CMD ["node", "demo/demo-server.js"]
