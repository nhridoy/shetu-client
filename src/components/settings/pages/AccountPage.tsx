import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { Avatar } from "@/components/common/Avatar";
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from "@/components/settings/ui";
import { Button } from "@/components/ui/Button";
import { FormInput } from "@/components/ui/forms/FormInput";
import { extractError } from "@/lib/common/extractError";
import {
  type ChangePasswordFormSchema,
  changePasswordFormDefaultValues,
  changePasswordFormSchema,
} from "@/lib/schema/auth/changePasswordFormSchema";
import {
  type ProfileFormSchema,
  profileFormDefaultValues,
  profileFormSchema,
} from "@/lib/schema/settings/profileFormSchema";
import { useAuthStore } from "@/stores/auth/authStore";
import DeleteAccountDialog from "../security/DeleteAccountDialog";

type Status = { ok: boolean; text: string } | null;

const StatusLine = ({ status }: { status: Status }) =>
  status && (
    <p
      role={status.ok ? "status" : "alert"}
      className={
        status.ok ? "text-xs text-green-400" : "text-xs text-danger-400"
      }
    >
      {status.text}
    </p>
  );

export default function AccountPage() {
  const user = useAuthStore((s) => s.user);
  const updateProfile = useAuthStore((s) => s.updateProfile);
  const changePassword = useAuthStore((s) => s.changePassword);
  const [profileStatus, setProfileStatus] = useState<Status>(null);
  const [passwordStatus, setPasswordStatus] = useState<Status>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const profileForm = useForm<ProfileFormSchema>({
    resolver: zodResolver(profileFormSchema),
    defaultValues: {
      full_name: user?.full_name || profileFormDefaultValues.full_name,
      email: user?.email || profileFormDefaultValues.email,
    },
  });
  const passwordForm = useForm<ChangePasswordFormSchema>({
    resolver: zodResolver(changePasswordFormSchema),
    defaultValues: changePasswordFormDefaultValues,
  });

  const saveProfile = async (data: ProfileFormSchema) => {
    setProfileStatus(null);
    try {
      await updateProfile({ full_name: data.full_name, email: data.email });
      setProfileStatus({ ok: true, text: "Profile updated" });
    } catch (err) {
      setProfileStatus({
        ok: false,
        text: extractError(err, "Failed to update profile"),
      });
    }
  };

  const savePassword = async (data: ChangePasswordFormSchema) => {
    setPasswordStatus(null);
    try {
      await changePassword(data.currentPassword, data.newPassword);
      setPasswordStatus({ ok: true, text: "Password changed" });
      passwordForm.reset();
    } catch (err) {
      setPasswordStatus({
        ok: false,
        text: extractError(err, "Failed to change password"),
      });
    }
  };

  return (
    <SettingsPage title="Account" description="Your profile and sign-in.">
      {user && (
        <div className="flex items-center gap-4 rounded-xl border border-dark-800 bg-dark-900 p-5">
          <Avatar
            id={user.id}
            name={user.full_name}
            email={user.email}
            avatarUrl={user.avatar_url}
            size={52}
          />
          <div className="min-w-0">
            <p className="truncate text-base font-medium text-white">
              {user.full_name || user.email}
            </p>
            {user.full_name && (
              <p className="truncate text-sm text-dark-400">{user.email}</p>
            )}
          </div>
        </div>
      )}

      <SettingsGroup title="Profile">
        <SettingsRow id="profile" title="Name and email" stacked>
          <form
            onSubmit={profileForm.handleSubmit(saveProfile)}
            className="space-y-4"
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <FormInput
                name="full_name"
                label="Full name"
                control={profileForm.control}
              />
              <FormInput
                name="email"
                label="Email"
                control={profileForm.control}
                type="email"
              />
            </div>
            <div className="flex items-center justify-end gap-3">
              <StatusLine status={profileStatus} />
              <Button
                type="submit"
                size="sm"
                disabled={profileForm.formState.isSubmitting}
              >
                Save profile
              </Button>
            </div>
          </form>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Password">
        <SettingsRow
          id="password"
          title="Change password"
          description="Your password also unlocks your encrypted vault."
          stacked
        >
          <form
            onSubmit={passwordForm.handleSubmit(savePassword)}
            className="space-y-4"
          >
            <FormInput
              name="currentPassword"
              label="Current password"
              control={passwordForm.control}
              type="password"
              required
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <FormInput
                name="newPassword"
                label="New password"
                control={passwordForm.control}
                type="password"
                required
              />
              <FormInput
                name="confirmPassword"
                label="Confirm new password"
                control={passwordForm.control}
                type="password"
                required
              />
            </div>
            <div className="flex items-center justify-end gap-3">
              <StatusLine status={passwordStatus} />
              <Button
                type="submit"
                size="sm"
                disabled={passwordForm.formState.isSubmitting}
              >
                Change password
              </Button>
            </div>
          </form>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Danger zone" danger>
        <SettingsRow
          id="delete-account"
          title="Delete account"
          description="Deletes your account and everything synced to it. You have 30 days to change your mind."
        >
          <Button
            type="button"
            variant="soft-destructive"
            size="sm"
            onClick={() => setDeleteOpen(true)}
          >
            Delete account…
          </Button>
        </SettingsRow>
      </SettingsGroup>
      {deleteOpen && (
        <DeleteAccountDialog onClose={() => setDeleteOpen(false)} />
      )}
    </SettingsPage>
  );
}
