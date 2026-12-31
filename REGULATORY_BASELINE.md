# Regulatory Baseline — ITSM Workflow Intelligence Tool v25

This document records every regulatory framework, standard and platform reference
embedded in the tool, the version or publication it was written against, and the
date it was last reviewed.

The tool's content layer (`itsm-content-v25.json`) is monitored weekly by a GitHub
Actions workflow that checks FCA and EBA news and GOV.UK data protection pages. When a relevant
headline is detected, a notice is added to the JSON and surfaced to users via the
📋 Reg button in the tool nav.

**Guidance in this tool is informational only.** It is not legal or compliance advice.
For decisions specific to your organisation, engage your compliance team.

---

## Regulatory Frameworks

| Framework | Provisions referenced | Version / publication | Last reviewed |
|---|---|---|---|
| **FCA Handbook — SUP 15** | SUP 15.3.1R (notify immediately of matters having a serious regulatory impact); SUP 15.14 for payment service providers | FCA Handbook as at 31 December 2026 | December 2026 |
| **FCA PS26/2 (with FG26/3 and FG26/4)** | New operational incident and material third party reporting rules. **Apply from 18 March 2027** | Policy Statement PS26/2, 18 March 2026 | December 2026 |
| **FCA PS21/3** | Operational resilience — impact tolerances for important business services | Policy Statement PS21/3, March 2021 (transitional period ended 31 March 2025) | December 2026 |
| **FCA CP22/25 / SS1/21** | Operational resilience joint statement with PRA | FCA/PRA SS1/21, March 2021 | January 2026 |
| **DORA Article 9(4)(e)–(f)** | Protection and prevention: documented ICT change management (changes recorded, tested, assessed, approved, implemented and verified); documented policies for patches and updates | EU Regulation 2022/2554 (verified against EUR-Lex text) | December 2026 |
| **DORA Article 17** | ICT-related incident management process: record all incidents, root causes identified and addressed, classification procedures, roles and responsibilities, escalation, and major incidents reported to senior management and the management body (17(3)). *No explicit human-oversight or autonomous-closure rule.* | EU Regulation 2022/2554 (verified against EUR-Lex text) | December 2026 |
| **DORA Article 18** | ICT-related incident classification criteria | EU Regulation 2022/2554; criteria and materiality thresholds in Commission Delegated Regulation (EU) 2024/1772 (OJ 25.6.2024) | December 2026 |
| **DORA Article 19** | Major ICT-related incident reporting (initial notification, intermediate and final report). Time limits are set by Commission Delegated Regulation (EU) 2025/301, Art. 5: initial within 4h of classification as major and no later than 24h from awareness; intermediate within 72h of the initial; final within one month of the intermediate. | EU Regulation 2022/2554 Art. 19(4); Delegated Regulation (EU) 2025/301 (OJ 20.2.2025) | December 2026 |
| **DORA Article 30** | Key contractual provisions for ICT third-party service providers, incl. assistance during ICT incidents (30(2)(f)) and notice/reporting obligations for critical or important functions (30(3)(b)). *Previously cited as Article 28 (which is general principles).* | EU Regulation 2022/2554 | October 2026 |
| **UK GDPR Article 33** | Personal data breach notification to the ICO without undue delay and, where feasible, within 72 hours | UK GDPR as amended by the Data (Use and Access) Act 2025; the regulator has been the Information Commission since 30 September 2026 | December 2026 |
| **UK GDPR Article 5(1)(c)** | Data minimisation principle — case reference over personal data in incident records | UK GDPR as retained post-Brexit | January 2026 |
| **ICO Breach Reporting** | 72-hour notification window; DPO engagement guidance | ICO guidance as at January 2026 | January 2026 |
| **PCI DSS** | Card data handling warnings; truncation and masking at point of entry | PCI DSS v4.0 | January 2026 |
| **Payment Services Regulations 2017** | Regulation 99: payment service providers notify the FCA of major operational or security incidents | PSRs 2017 as amended | December 2026 |

---

## Standards and Frameworks

| Standard | Provisions referenced | Version | Last reviewed |
|---|---|---|---|
| **ITIL 4** | Incident, Problem, Change, Service Review practice definitions and workflow | ITIL 4 (2019). Latest edition is ITIL (Version 5), released by PeopleCert in early 2026 | December 2026 |
| **ISO 20000** | IT service management alignment notes | ISO/IEC 20000-1:2018 | January 2026 |

---

## Platform References

| Platform | What is referenced | Version validated against | Last reviewed |
|---|---|---|---|
| **ServiceNow** | Default field names (incident, problem, change_request); ITSM workflow conventions | ServiceNow documentation and published table records; not a live instance | December 2026 |
| **Jira / JSM** | REST API v3 field names; issue type conventions | Atlassian developer documentation | December 2026 |
| **Confluence** | REST API v2 page creation (/wiki/api/v2/pages); space and page conventions | Atlassian developer documentation | December 2026 |
| **PagerDuty** | Alert payload fields | Webhook v3 | December 2026 |
| **Datadog** | Alert payload fields | Default webhook payload | December 2026 |
| **Dynatrace** | Alert payload fields | Problem notification placeholders | December 2026 |
| **New Relic** | Alert payload fields | Workflows default payload | December 2026 |
| **Grafana** | Alert payload fields | Alerting webhook payload | December 2026 |

---

## Known Pending Items

| Item | Detail | Expected resolution |
|---|---|---|
| *(none for DORA RTS)* | The Article 18 classification RTS (Delegated Regulation (EU) 2024/1772) and the Article 19 reporting RTS (Delegated Regulation (EU) 2025/301) are published; the earlier "pending final publication" notices were removed on 2026-10-10. Re-check for amending acts at each review. | — |
| **FCA PS26/2** | Update the SUP 15 and payment incident guidance when the new rules take effect. | 18 March 2027 |
| **DORA Article 19 (Digital Omnibus)** | Commission proposal COM(2025) 837 would route major incident reports through a single entry point. Not adopted at this review. | Not known |
| **ITIL 4 modules** | PeopleCert's current plan is to retire them. Decide whether to move the definitions to Version 5. | 31 December 2027 |

## Review Cadence

| Trigger | Action |
|---|---|
| FCA Handbook update published | Review SUP 15 and PS21/3 entries; update JSON if thresholds or obligations change |
| EBA/ESMA/EIOPA DORA publication | Review DORA entries; update JSON; remove pending flags if RTS finalised |
| ICO guidance update | Review UK GDPR breach notification entry |
| ServiceNow major release (bi-annual) | Validate field API names against release notes |
| Quarterly (minimum) | Review all entries; update `next_review` in `itsm-content-v25.json` |

The GitHub Actions workflow (`content-monitor.yml`) checks EBA and FCA news
and GOV.UK data protection pages weekly and adds notices automatically. It does not check ico.org.uk,
which has no feed it can read, so check that site by hand at each review. This file captures the authoritative
baseline that the content layer is validated against.

---

*Last reviewed: 31 December 2026 (rows marked December 2026)*  
*Maintained by: James Holford*  
*Tool version: v25*
