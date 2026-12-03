{{- define "string-artifacts.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "string-artifacts.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "string-artifacts.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "string-artifacts.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "string-artifacts.secret" -}}
{{ .Values.secrets.existingSecret | default (include "string-artifacts.fullname" .) }}
{{- end -}}

{{/* STORE_URL and BLOBS_URL as the values give them; empty when existingSecret holds them instead. */}}
{{- define "string-artifacts.storeURL" -}}
{{- if .Values.storage.records -}}
{{ .Values.storage.records }}
{{- else if .Values.postgres.enabled -}}
{{ printf "postgres://artifacts:%s@%s-postgres:5432/artifacts" (required "postgres.password is required with postgres.enabled" .Values.postgres.password) (include "string-artifacts.fullname" .) }}
{{- else if not .Values.secrets.existingSecret -}}
sqlite:///data/artifacts.db
{{- end -}}
{{- end -}}

{{- define "string-artifacts.blobsURL" -}}
{{- if .Values.storage.files -}}
{{ .Values.storage.files }}
{{- else if .Values.objectStore.enabled -}}
{{ printf "s3://%s?endpoint=http://%s-objectstore:9000&region=us-east-1" .Values.objectStore.bucket (include "string-artifacts.fullname" .) }}
{{- else if not .Values.secrets.existingSecret -}}
file:///data/blobs
{{- end -}}
{{- end -}}

{{/* What both containers read: the Secret, the TOML file, and with existingSecret the storage values, which hold no password. */}}
{{- define "string-artifacts.environment" -}}
envFrom:
  - secretRef:
      name: {{ include "string-artifacts.secret" . }}
env:
  - name: ARTIFACTS_CONFIG
    value: /etc/string-artifacts/artifacts.toml
  {{- /* WHY: the chart sets every setting itself and migrates in an init container. The image's own defaults would
  migrate again at start, and put a STORE_URL that existingSecret lacks on the pod's /data instead of failing. */}}
  - name: ARTIFACTS_DEFAULTS
    value: ""
  - name: TRUST_PROXY
    value: {{ .Values.trustProxy | quote }}
  {{- if .Values.secrets.existingSecret }}
  {{- with .Values.storage.records }}
  - name: STORE_URL
    value: {{ . | quote }}
  {{- end }}
  {{- with .Values.storage.files }}
  - name: BLOBS_URL
    value: {{ . | quote }}
  {{- end }}
  {{- end }}
{{- end -}}

{{/* "true" when records or files live on the pod's /data volume, which one pod at a time can own. */}}
{{- define "string-artifacts.onVolume" -}}
{{- if or (hasPrefix "sqlite:" (include "string-artifacts.storeURL" .)) (hasPrefix "file:" (include "string-artifacts.blobsURL" .)) }}true{{ end -}}
{{- end -}}

{{/* Settings in artifacts.toml form: each section of .Values.config, and the two origins. TOML has no null, so a key set to null is left out. */}}
{{- define "string-artifacts.toml" -}}
[domains]
app = {{ .Values.appOrigin | toJson }}
content = {{ .Values.contentOrigin | toJson }}
{{- range $section, $settings := .Values.config }}
{{- if $settings }}

[{{ $section }}]
{{- range $key, $value := $settings }}
{{- if not (kindIs "invalid" $value) }}
{{ $key }} = {{ $value | toJson }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end -}}
