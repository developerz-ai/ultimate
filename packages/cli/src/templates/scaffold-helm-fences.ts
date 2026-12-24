// What a compromised pod of the scaffolded chart can reach: its `/tmp`, bounded, and its ports,
// fenced by one NetworkPolicy per role and one for the migrate Job. The framework chart's own
// (`docker/helm/`), mirrored — `scaffold-helm-parity.test.ts` holds the two to each other.

import type { GeneratedFile, NameSet } from './naming';

/**
 * `networkPolicy.egress` as `values.yaml` defaults it, and the floor of the migrate Job's own list:
 * one text, so the two cannot name different backends.
 */
export const CHART_EGRESS = `# Port 53 to cluster pods (CoreDNS behind kube-dns) and NodeLocal DNSCache's 169.254.20.10.
- to:
    - namespaceSelector: {}
    - ipBlock: { cidr: 169.254.20.10/32 }
  ports:
    - { port: 53, protocol: UDP }
    - { port: 53, protocol: TCP }
# Every pod in the cluster, on every port: an in-cluster Postgres, NATS, Redis or collector in
# any namespace — named by selector, because some CNIs never match a pod by its ipBlock.
- to:
    - namespaceSelector: {}
# Every routable address, private ranges included; never metadata or link-local.
- to:
    - ipBlock:
        cidr: 0.0.0.0/0
        except: [169.254.0.0/16]
    - ipBlock:
        cidr: ::/0
        except: [fe80::/10, fd00:ec2::254/128, 64:ff9b::a9fe:a9fe/128]`;

/** `text` with every line set in by `by` spaces: a block of YAML under its key. */
export const indented = (text: string, by: number): string =>
  text.replaceAll(/^(?=.)/gm, ' '.repeat(by));

const volumes = (app: NameSet): string => `{{/*
The writable scratch every pod mounts at /tmp — the root filesystem is read-only. Bounded, because
an emptyDir with no sizeLimit is node disk: one role filling /tmp evicts its NEIGHBOURS for disk
pressure, where with a limit the kubelet evicts that pod alone.
*/}}
{{- define "${app.kebab}.tmpVolume" -}}
- name: tmp
  emptyDir:
    sizeLimit: {{ required "tmp.sizeLimit is unset — set it in your values (e.g. 512Mi): an unbounded /tmp is node disk" (default dict .Values.tmp).sizeLimit | quote }}
{{- end -}}
`;

const networkPolicy = (app: NameSet): string => `{{/*
One NetworkPolicy per enabled role: \`http\` (web, sync) from networkPolicy.httpFrom, \`metrics\`
(every role) from networkPolicy.metricsFrom, nothing else. A \`from\` that renders empty is omitted,
which Kubernetes reads as "any source". Egress renders networkPolicy.egress verbatim: values.yaml
defaults it FILTERED, closed only where it is dangerous — DNS, every pod in every namespace and every
routable address pass (private ranges and CGNAT included, so a VPC database keeps working), never the
metadata endpoint or link-local. The recipe that narrows it is beside the value; \`egress: []\` turns
filtering off. Serving roles only: the migrate Job runs before this exists, so its own policy is a
hook beside it (migrate-networkpolicy.yaml).
*/}}
{{- if .Values.networkPolicy.enabled }}
{{- range $role, $cfg := .Values.roles }}
{{- if $cfg.enabled }}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "${app.kebab}.fullname" $ }}-{{ $role }}
  labels:
    {{- include "${app.kebab}.labels" $ | nindent 4 }}
    app.kubernetes.io/component: {{ $role }}
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/instance: {{ $.Release.Name | quote }}
      app.kubernetes.io/component: {{ $role }}
  policyTypes:
    - Ingress
    {{- if $.Values.networkPolicy.egress }}
    - Egress
    {{- end }}
  ingress:
    {{- if $cfg.port }}
    - ports:
        - port: http
          protocol: TCP
      {{- with $.Values.networkPolicy.httpFrom }}
      from: {{- toYaml . | nindent 8 }}
      {{- end }}
    {{- end }}
    - ports:
        - port: metrics
          protocol: TCP
      {{- with $.Values.networkPolicy.metricsFrom }}
      from: {{- toYaml . | nindent 8 }}
      {{- end }}
  {{- with $.Values.networkPolicy.egress }}
  egress: {{- toYaml . | nindent 4 }}
  {{- end }}
{{- end }}
{{- end }}
{{- end }}
`;

const migrateNetworkPolicy = (app: NameSet): string => `{{/*
The migrate Job's own NetworkPolicy. Its pod holds the schema owner's DATABASE_URL, and unfenced it
could ask the cloud metadata endpoint for the node's credentials too. A HOOK, because the Job is one:
Helm creates the release's ordinary objects, networkpolicy.yaml's among them, only after it has
succeeded. A lower weight than the Job's (an earlier Argo CD wave), so the policy exists before the
pod does.

Never hook-succeeded: Helm 3.19 and later, 4 included, deletes the hooks that succeeded when a later
one fails. A Job still running when --timeout passes has failed, so its pod would run on unfenced.
The policy stays until the next deploy replaces it. After networkPolicy.enabled: false or an
uninstall it is yours to delete: kubectl delete networkpolicy -l app.kubernetes.io/component=migrate

No ingress rule: the Job opens no port, so nothing may connect to it. Egress is the chart's DEFAULT
list and then your networkPolicy.egress rules, never yours alone: a list narrowed to what the roles
dial (a pooler) may leave out the server migrate dials, and a Job cut off from it holds every deploy.
\`egress: []\` turns filtering off here as well.
*/}}
{{- define "${app.kebab}.migrateEgress" -}}
${CHART_EGRESS}
{{- end -}}
{{- if and .Values.migrate.enabled .Values.networkPolicy.enabled }}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "${app.kebab}.fullname" . }}-migrate
  labels:
    {{- include "${app.kebab}.labels" . | nindent 4 }}
    app.kubernetes.io/component: migrate
  annotations:
    helm.sh/hook: pre-install,pre-upgrade,pre-rollback
    helm.sh/hook-weight: "-10"
    helm.sh/hook-delete-policy: before-hook-creation
    argocd.argoproj.io/hook: Sync
    argocd.argoproj.io/sync-wave: "-2"
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/instance: {{ .Release.Name | quote }}
      app.kubernetes.io/component: migrate
  policyTypes:
    - Ingress
    {{- if .Values.networkPolicy.egress }}
    - Egress
    {{- end }}
  {{- with .Values.networkPolicy.egress }}
  {{- $rules := include "${app.kebab}.migrateEgress" $ | fromYamlArray }}
  {{- $known := list }}
  {{- range $rules }}
  {{- $known = append $known (toJson .) }}
  {{- end }}
  {{- range . }}
  {{- if not (has (toJson .) $known) }}
  {{- $rules = append $rules . }}
  {{- end }}
  {{- end }}
  egress: {{- toYaml $rules | nindent 4 }}
  {{- end }}
{{- end }}
`;

/** The bounded /tmp helper, the per-role NetworkPolicy and the migrate Job's, one file each. */
export function helmFenceFiles(app: NameSet): readonly GeneratedFile[] {
  return [
    { path: 'docker/helm/templates/_volumes.tpl', contents: volumes(app) },
    { path: 'docker/helm/templates/networkpolicy.yaml', contents: networkPolicy(app) },
    {
      path: 'docker/helm/templates/migrate-networkpolicy.yaml',
      contents: migrateNetworkPolicy(app),
    },
  ];
}
