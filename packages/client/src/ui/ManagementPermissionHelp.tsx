import { Icon } from './LobbyIcons.tsx'

interface ManagementPermissionHelpProps {
  featureName: string
  sourceLocation: string
  destinationLocation: string
  /** 面向用户的补充说明（如页面创建入口、填写/学生端不受影响） */
  hint?: string
}

export function ManagementPermissionHelp({
  featureName, sourceLocation, destinationLocation, hint,
}: ManagementPermissionHelpProps) {
  return (
    <section className="management-permission-help">
      <h2><Icon name="lock" size={16} />管理权限</h2>
      <p className="management-permission-warning">
        {featureName}管理凭证仅保存在当前浏览器，丢失后无法找回。换设备或清除浏览器数据前，请先用转移码迁移权限。
      </p>
      <details>
        <summary>了解管理权限转移</summary>
        <p>
          在{sourceLocation}生成一次性转移码，再在{destinationLocation}兑换。兑换后旧凭证立即失效；
          请勿将转移码分享给他人。
        </p>
        {hint && <p>{hint}</p>}
      </details>
    </section>
  )
}
