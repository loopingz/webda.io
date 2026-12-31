# Security Policy

## Supported Versions

Security fixes are backported to the current major line and active maintenance branches:

| Version | Supported | Notes |
| --- | :---: | --- |
| `4.x` (`main`) | Yes | Active development & pre-release / GA security fixes |
| `3.x` (`maintenance/v3.x`) | Maintenance | Critical security fixes only |
| `< 3.0` | No | End of life — please upgrade |

Webda packages require the latest security release of supported Node.js LTS lines (`^24.24.0 || >=26.15.0`).

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, please use one of the following private disclosure channels:

1. **GitHub Private Vulnerability Reporting (Preferred):**  
   Report privately via [GitHub Security Advisories](https://github.com/loopingz/webda.io/security/advisories/new).
2. **Direct Email:**  
   Email [security@webda.io](mailto:security@webda.io) / [loopingz@loopingz.com](mailto:loopingz@loopingz.com) with `[SECURITY]` in the subject line.

### What to Include

- Affected package(s) and version(s)
- Step-by-step reproduction instructions or a minimal proof of concept
- Potential impact and any suggested remediation

### Disclosure & Response Timeline

- **Acknowledgment:** Within 3 business days
- **Triage & severity assessment:** Within 7 business days
- **Coordinated disclosure:** We follow a 90-day coordinated disclosure window and publish a GitHub Security Advisory (and CVE when applicable) once a fix is released.
