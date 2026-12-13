# Current limitations

Queue Management is a partial local release candidate. Use synthetic data on loopback. The public repository publishes source for review and development.

- Production identity and external payment and messaging transports remain disabled. Hosted configuration, privacy, recovery and capacity require independent validation.
- The isolated HTTPS guest screen can exchange an existing credential for a visit cookie and open a linked queue snapshot. It uses a separately configured admission verifier. Live WebSocket handoff and loss of both guest credentials remain outside this workflow.
- Unattended local scheduling covers no-show processing. Broader scheduler capabilities, safe queue consolidation and expanded recurrence remain open.
- The public waiting board reports a rounded range only when the bounded simulation has enough data. It depends on current staff, service and queue state and makes no individual service guarantee.
- Local test and storage measurements do not establish hosted free-tier capacity or full accessibility acceptance.
