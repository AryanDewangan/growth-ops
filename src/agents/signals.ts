// Rule book for the four Stage 2 signals. Used directly when Groq is not configured,
// and as a pre-filter that decides which sentences are worth sending to the model.
export type Signal = "security" | "compliance" | "enterprise" | "hiring" | "cloud";
export type Strength = "weak" | "moderate" | "strong";
type Rule = { re: RegExp; strength: Strength; reason: string; pages?: RegExp };

export const RULES: Record<Exclude<Signal, "hiring">, Rule[]> = {
  compliance: [
    { re: /\b(working towards|in the process of|pursuing|preparing for|currently undergoing|in progress)\b.{0,60}\b(SOC ?2|ISO ?27001|HIPAA|PCI|FedRAMP)/i, strength: "strong", reason: "They say a certification is in progress, the moment compliance automation helps most." },
    { re: /\bSOC ?2\b.{0,40}\bType (I|II|1|2)\b|\bSOC ?2\b.{0,30}\b(certified|compliant|report|attestation|audit)/i, strength: "strong", reason: "Publicly claims SOC 2; renewals and continuous monitoring are ongoing work Sprinto automates." },
    { re: /\bISO\/?(?:IEC)? ?27001\b/i, strength: "strong", reason: "References ISO 27001, a framework Sprinto automates." },
    { re: /\b(HIPAA|PCI[- ]DSS|FedRAMP|ISO ?27701|ISO ?42001|DORA|NIS ?2)\b/i, strength: "moderate", reason: "Mentions a regulated framework, so it carries compliance obligations." },
    { re: /\btrust (center|centre|portal)\b/i, strength: "moderate", reason: "Runs a trust center, which buyers use during security reviews." },
    { re: /\bGDPR\b.{0,40}\b(compliant|compliance|certified|DPA|data processing agreement)\b|\b(compliant|compliance) with (the )?GDPR\b/i, strength: "moderate", reason: "States GDPR compliance commitments." },
    { re: /\b(security questionnaires?|vendor (security )?reviews?|due diligence)\b/i, strength: "moderate", reason: "Mentions security questionnaires or vendor reviews, typical of enterprise sales cycles." },
    { re: /\bGDPR\b/i, strength: "weak", reason: "Mentions GDPR (often privacy-policy boilerplate)." },
  ],
  security: [
    { re: /\b(CISO|chief information security officer|head of security|our (dedicated |internal |in-house )?security team|dedicated security (team|function))\b/i, strength: "strong", reason: "Has a named security function." },
    { re: /\b(penetration test(s|ing)?|pen[- ]?tests?|bug bounty|vulnerability disclosure|responsible disclosure)\b/i, strength: "strong", reason: "Runs formal security testing or disclosure programs." },
    { re: /\b(encrypt(ed|ion) (at rest|in transit)|AES-?256|TLS ?1\.[23])\b/i, strength: "moderate", reason: "Documents security controls in detail." },
    { re: /\b(SSO|SAML|SCIM|role[- ]based access|RBAC|audit logs?|MFA|two[- ]factor)\b/i, strength: "moderate", reason: "Offers security controls enterprise buyers ask for." },
    { re: /\b(security|secure) (practices|program|overview|whitepaper|page)\b/i, strength: "moderate", reason: "Publishes security documentation." },
  ],
  cloud: [
    { re: /\b(hosted|runs?|built|deployed|infrastructure|data (is )?stored)\b.{0,40}\b(AWS|Amazon Web Services|Google Cloud( Platform)?|GCP|Microsoft Azure|Azure)\b|\b(AWS|GCP|Azure)\b.{0,20}\b(regions?|data cent(er|re)s?|infrastructure)\b/i, strength: "strong", reason: "Runs on a public cloud: the infrastructure Sprinto connects to for automated evidence." },
    { re: /\b(Kubernetes|k8s|Terraform|serverless|microservices|cloud[- ]native|multi[- ]cloud|infrastructure as code)\b/i, strength: "moderate", reason: "Cloud-native engineering practices." },
    { re: /\b(AWS|Amazon Web Services|Google Cloud|GCP|Azure|Snowflake|Datadog)\b/i, strength: "weak", reason: "Mentions a cloud platform." },
  ],
  enterprise: [
    { re: /\b(enterprise (plan|tier|edition|pricing|grade|customers?|teams?|ready|security))\b/i, strength: "strong", reason: "Explicit enterprise offering or positioning." },
    { re: /\bFortune ?(500|100|1000)\b|\bGlobal 2000\b/i, strength: "strong", reason: "Claims large-enterprise customers." },
    { re: /\b(contact sales|talk to sales|custom pricing|request a demo|book a demo)\b/i, strength: "moderate", reason: "Sales-led motion typical of selling to larger companies." },
    { re: /\b(SLA|uptime guarantee|dedicated (account|customer success) manager|premium support|99\.9+%)\b/i, strength: "moderate", reason: "Offers enterprise service terms." },
    { re: /\b(trusted by|used by|customers include|loved by)\b.{0,80}/i, strength: "weak", reason: "Customer-logo claim; check which customers." },
    { re: /\benterprises?\b/i, strength: "weak", reason: "Mentions enterprises." },
  ],
};

export const SECURITY_JOB = /\b(security|infosec|cyber|GRC|governance,? risk|compliance|privacy|trust|IT (manager|admin|operations)|devsecops|SOC analyst)\b/i;
export const ENTERPRISE_JOB = /\b(enterprise (account|sales|AE)|strategic accounts?|solutions? (engineer|consultant|architect)|sales engineer|named accounts|enterprise customer success)\b/i;
export const NOT_RELEVANT_JOB = /\b(social security|security guard|food safety)\b/i;
export const FRAMEWORK_IN_JD = /\b(SOC ?2|ISO ?27001|HIPAA|GDPR|PCI[- ]DSS|FedRAMP|security questionnaires?|vendor security reviews?)\b/i;

export const PREFILTER = /\b(SOC ?2|ISO|GDPR|HIPAA|PCI|FedRAMP|complian|certif|audit|security|secure|encrypt|SSO|SAML|SCIM|RBAC|penetration|pen[- ]?test|bug bounty|disclosure|trust|enterprise|Fortune|SLA|uptime|contact sales|demo|customers|trusted by|privacy|CISO|regulat|questionnaire|AWS|Amazon Web Services|Google Cloud|GCP|Azure|Kubernetes|Terraform|serverless|cloud)\b/i;
export const CLOUD_IN_JD = /\b(AWS|Amazon Web Services|GCP|Google Cloud|Azure|Kubernetes|k8s|Terraform|EKS|GKE|AKS)\b/;

export const STRENGTH_POINTS: Record<Strength, number> = { weak: 1, moderate: 2, strong: 3 };

export function matchSentence(signal: Exclude<Signal, "hiring">, sentence: string): Rule | null {
  for (const r of RULES[signal]) if (r.re.test(sentence)) return r;
  return null;
}

export function normWs(s: string) {
  return s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
}
