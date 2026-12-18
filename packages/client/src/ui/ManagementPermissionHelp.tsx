interface ManagementPermissionHelpProps {
  featureName: string
  sourceLocation: string
  destinationLocation: string
}

export function ManagementPermissionHelp({
  featureName, sourceLocation, destinationLocation,
}: ManagementPermissionHelpProps) {
  return (
    <section className="management-permission-help">
      <p className="management-permission-warning">
        {featureName}管理凭证仅保存在当前浏览器，丢失后无法找回；更换设备前请使用一次性转移码迁移权限。
      </p>
      <details>
        <summary>了解管理权限转移</summary>
        <p>
          在{sourceLocation}生成一次性转移码，再在{destinationLocation}兑换。兑换后旧凭证立即失效；
          请勿将转移码分享给他人。
        </p>
      </details>
    </section>
  )
}
