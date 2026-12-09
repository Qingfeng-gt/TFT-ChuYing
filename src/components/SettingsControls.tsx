import styled from 'styled-components';
import {hextechButtonGhost} from '../styles/hextech';

export const SettingItem = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;

  &:not(:last-child) {
    margin-bottom: ${props => props.theme.spacing.medium};
    padding-bottom: ${props => props.theme.spacing.medium};
    border-bottom: 1px solid ${props => props.theme.colors.divider};
  }
`;

export const SettingInfo = styled.div`
  display: flex;
  align-items: center;
  gap: ${props => props.theme.spacing.large};
`;

export const SettingText = styled.div`
  h3 {
    font-size: ${props => props.theme.fontSizes.medium};
    font-weight: 600;
    color: ${props => props.theme.colors.goldBright};
    text-align: start;
  }

  p {
    font-size: ${props => props.theme.fontSizes.small};
    color: ${props => props.theme.colors.textSecondary};
    margin-top: 0.3rem;
  }
`;

export const ActionButton = styled.button`
  ${hextechButtonGhost};
`;

export const SelectWrapper = styled.select`
  background-color: ${props => props.theme.colors.sidebarBg};
  color: ${props => props.theme.colors.goldBright};
  border: 1px solid ${props => props.theme.colors.goldDim};
  border-radius: ${props => props.theme.borderRadius};
  padding: 0.5rem 1rem;
  font-size: ${props => props.theme.fontSizes.small};
  cursor: pointer;
  transition: all 0.2s ease-in-out;
  min-width: 120px;

  &:hover {
    border-color: ${props => props.theme.colors.gold};
  }

  &:focus {
    outline: none;
    border-color: ${props => props.theme.colors.gold};
    box-shadow: 0 0 8px ${props => props.theme.colors.gold}44;
  }

  option {
    background-color: ${props => props.theme.colors.sidebarBg};
    color: ${props => props.theme.colors.text};
  }
`;

export const NumberInput = styled.input`
  background-color: ${props => props.theme.colors.sidebarBg};
  color: ${props => props.disabled ? props.theme.colors.textDisabled : props.theme.colors.goldBright};
  border: 1px solid ${props => props.theme.colors.goldDim};
  border-radius: ${props => props.theme.borderRadius};
  padding: 0.4rem 0.6rem;
  font-size: ${props => props.theme.fontSizes.small};
  cursor: ${props => props.disabled ? 'not-allowed' : 'text'};
  opacity: ${props => props.disabled ? 0.6 : 1};
  transition: all 0.2s ease-in-out;
  width: 56px;
  text-align: center;

  &:hover:not(:disabled) {
    border-color: ${props => props.theme.colors.gold};
  }

  &:focus {
    outline: none;
    border-color: ${props => props.theme.colors.gold};
    box-shadow: 0 0 8px ${props => props.theme.colors.gold}44;
  }

  -moz-appearance: textfield;
  &::-webkit-outer-spin-button,
  &::-webkit-inner-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
`;
