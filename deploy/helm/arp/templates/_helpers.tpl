{{/* Names */}}
{{- define "arp.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "arp.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Selector labels for one component: include "arp.selector" (list $ "api") */}}
{{- define "arp.selector" -}}
{{- $ := index . 0 -}}
app.kubernetes.io/name: {{ $.Chart.Name }}
app.kubernetes.io/instance: {{ $.Release.Name }}
app.kubernetes.io/component: {{ index . 1 }}
{{- end -}}

{{- define "arp.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "arp.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "arp.apiImage" -}}
{{- printf "%s:%s" .Values.images.api.repository .Values.images.api.tag -}}
{{- end -}}

{{- define "arp.webImage" -}}
{{- printf "%s:%s" .Values.images.web.repository .Values.images.web.tag -}}
{{- end -}}

{{/*
The public origin of an Ingress host: scheme://host[:port], the port only when it isn't the scheme's default.
Usage: include "arp.ingressOrigin" (list $ .Values.ingress.app.host)
*/}}
{{- define "arp.ingressOrigin" -}}
{{- $ := index . 0 -}}
{{- $scheme := $.Values.ingress.scheme -}}
{{- $port := "" -}}
{{- if not (kindIs "invalid" $.Values.ingress.port) -}}{{- $port = toString $.Values.ingress.port -}}{{- end -}}
{{- if or (and (eq $scheme "http") (eq $port "80")) (and (eq $scheme "https") (eq $port "443")) -}}{{- $port = "" -}}{{- end -}}
{{- printf "%s://%s%s" $scheme (index . 1) (ternary (printf ":%s" $port) "" (ne $port "")) -}}
{{- end -}}

{{/* APP_ORIGIN and CONTENT_ORIGIN (and web's NEXT_PUBLIC_CONTENT_ORIGIN): from the Ingress hosts when it is on, so they
can't drift from what browsers use; otherwise appOrigin/contentOrigin. */}}
{{- define "arp.appOrigin" -}}
{{- if .Values.ingress.enabled -}}{{- include "arp.ingressOrigin" (list . .Values.ingress.app.host) -}}
{{- else -}}{{- trimSuffix "/" .Values.appOrigin -}}{{- end -}}
{{- end -}}

{{- define "arp.contentOrigin" -}}
{{- if .Values.ingress.enabled -}}{{- include "arp.ingressOrigin" (list . .Values.ingress.content.host) -}}
{{- else -}}{{- trimSuffix "/" .Values.contentOrigin -}}{{- end -}}
{{- end -}}

{{/* Checks JSON Schema can't express (it can't compare two values). They run at helm install/upgrade/template. */}}
{{- define "arp.validate" -}}
{{- if .Values.ingress.enabled -}}
{{- $app := lower .Values.ingress.app.host -}}
{{- $content := lower .Values.ingress.content.host -}}
{{- if eq $app $content -}}
{{- fail "ingress.content.host must differ from ingress.app.host: the content origin needs its own registrable domain (ADR-017, security-boundaries §5.1)" -}}
{{- end -}}
{{- if or (hasSuffix (printf ".%s" $app) $content) (hasSuffix (printf ".%s" $content) $app) -}}
{{- fail "ingress.content.host and ingress.app.host must not be subdomains of each other: a subdomain shares cookies and same-site context with its parent (ADR-017, security-boundaries §5.1)" -}}
{{- end -}}
{{- end -}}
{{- if eq (include "arp.appOrigin" .) (include "arp.contentOrigin" .) -}}
{{- fail "contentOrigin must differ from appOrigin (ADR-017)" -}}
{{- end -}}
{{- end -}}

{{/*
extraEnv may only add plain settings the chart doesn't model. It refuses, in every component:
- names the chart sets itself (they are validated by the schema; a duplicate key would bypass it), including the
  STORAGE_/S3_/LIBRARY_/PYTHON_ families that must be identical across components (use storage.policy, library, python);
- secret names (deployment.md marks them secret): they come only by reference to an existing Secret, never in a
  ConfigMap. Besides the known names, anything that looks like a credential (TOKEN, SECRET, PASSWORD, _KEY) is refused.
Values carrying credentials in a URL (scheme://user:password@host) are refused too.
Usage: include "arp.checkExtraEnv" (list "api" .Values.api.extraEnv)
*/}}
{{- define "arp.checkExtraEnv" -}}
{{- $component := index . 0 -}}
{{- $owned := list "DEPLOYMENT_ENV" "LOG_LEVEL" "AUTH_MODE" "DEV_AUTH_DEFAULT_USER" "API_HOST" "API_PORT" "CONTENT_PORT" "APP_ORIGIN" "CONTENT_ORIGIN" "MODEL_ENDPOINT_ALLOWLIST" "AGENT_PROVIDER_ATTRIBUTION" "AGENT_WORKER_CONCURRENCY" "SIMULATOR_URL" "PLATFORM_API_URL" "MOCK_API_URL" "NEXT_PUBLIC_CONTENT_ORIGIN" "PORT" "HOSTNAME" "NODE_ENV" -}}
{{- $secret := list "DATABASE_URL" "REDIS_URL" "LINEAGE_REDACTION_KEY" "SIMULATOR_TOKEN" "SANDBOX_MANAGER_TOKEN" -}}
{{- range $name, $value := index . 1 -}}
{{- $where := printf "%s.extraEnv.%s" $component $name -}}
{{- if regexMatch "^(STORAGE_|TRASH_RETENTION_DAYS$)" $name -}}
{{- fail (printf "%s: set it through storage.policy (applies to api and both workers)" $where) -}}
{{- else if regexMatch "^LIBRARY_" $name -}}
{{- fail (printf "%s: set it through library (applies to api and both workers)" $where) -}}
{{- else if regexMatch "^PYTHON_" $name -}}
{{- fail (printf "%s: set it through python (applies to api and both workers)" $where) -}}
{{- else if has $name (list "AWS_REGION" "AWS_DEFAULT_REGION" "S3_REGION") -}}
{{- fail (printf "%s: set the region through storage.s3.region (S3_REGION)" $where) -}}
{{- else if regexMatch "^S3_" $name -}}
{{- fail (printf "%s: set it through storage.s3 (see values.yaml)" $where) -}}
{{- else if eq $name "SANDBOX_MANAGER_URL" -}}
{{- fail (printf "%s: the sandbox-manager is not in this chart (its runtime is Phase 6 ticket 06) and its token can't be supplied, so the job-worker would exit 78; see README › Known limits" $where) -}}
{{- else if has $name $owned -}}
{{- fail (printf "%s: the chart sets %s itself; use its own value (see values.yaml)" $where $name) -}}
{{- end -}}
{{- if regexMatch "://[^/@]*:[^/@]*@" (toString $value) -}}
{{- fail (printf "%s: the value carries credentials in a URL; put the whole value in a Secret, never in a ConfigMap" $where) -}}
{{- end -}}
{{- if or (has $name $secret) (regexMatch "^(AWS_|MODEL_SECRET_)" $name) (regexMatch "(TOKEN|SECRET|PASSWORD|_KEY$|_KEY_)" $name) -}}
{{- fail (printf "%s looks like a secret: secrets come only by reference to an existing Secret, never in a ConfigMap" $where) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Pod-level security: every pod runs as the images' node user (1000), never root. */}}
{{- define "arp.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Container-level security. readOnlyRootFilesystem everywhere; /tmp is an emptyDir (tsx caches compiled code there). */}}
{{- define "arp.containerSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
readOnlyRootFilesystem: true
allowPrivilegeEscalation: false
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/* Secret references shared by api, agent-worker and job-worker: DATABASE_URL and REDIS_URL. */}}
{{- define "arp.coreSecretEnv" -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.existingSecret | quote }}
      key: {{ .Values.secrets.keys.databaseUrl | quote }}
- name: REDIS_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.secrets.existingSecret | quote }}
      key: {{ .Values.secrets.keys.redisUrl | quote }}
{{- with .Values.storage.s3.existingSecret }}
- name: AWS_ACCESS_KEY_ID
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ $.Values.storage.s3.keys.accessKeyId | quote }}
- name: AWS_SECRET_ACCESS_KEY
  valueFrom:
    secretKeyRef:
      name: {{ . | quote }}
      key: {{ $.Values.storage.s3.keys.secretAccessKey | quote }}
{{- end }}
{{- end -}}

{{/* ConfigMap data shared by api, agent-worker and job-worker: environment, storage, Library caps, run_python. */}}
{{- define "arp.sharedConfig" -}}
DEPLOYMENT_ENV: {{ .Values.deploymentEnv | quote }}
LOG_LEVEL: {{ .Values.logLevel | quote }}
STORAGE_BACKEND: "s3"
S3_BUCKET: {{ .Values.storage.s3.bucket | quote }}
S3_REGION: {{ .Values.storage.s3.region | quote }}
{{- with .Values.storage.s3.endpoint }}
S3_ENDPOINT: {{ . | quote }}
{{- end }}
S3_FORCE_PATH_STYLE: {{ .Values.storage.s3.forcePathStyle | toString | quote }}
{{- range $k, $v := .Values.storage.policy }}
{{ $k | quote }}: {{ $v | toString | quote }}
{{- end }}
{{- range $k, $v := .Values.library }}
{{ $k | quote }}: {{ $v | toString | quote }}
{{- end }}
{{- range $k, $v := .Values.python }}
{{ $k | quote }}: {{ $v | toString | quote }}
{{- end }}
{{- end -}}

{{/* Pod scheduling, shared by every pod. */}}
{{- define "arp.scheduling" -}}
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* NetworkPolicy egress rules: the concatenation of the given rule lists (empty lists add nothing). An empty result
renders [] (no egress allowed). Usage: include "arp.egressRules" (list $np.dns $np.egress.database) */}}
{{- define "arp.egressRules" -}}
{{- $rules := list -}}
{{- range . -}}{{- $rules = concat $rules (default (list) .) -}}{{- end -}}
{{- if $rules -}}{{- toYaml $rules -}}{{- else -}}[]{{- end -}}
{{- end -}}
